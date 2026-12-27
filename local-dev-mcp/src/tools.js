import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import {
  canonicalizeRoots,
  validatePath,
  validateCommand,
  runGuardedCommand,
  truncateOutput,
  isProtectedPath
} from './guardrails.js';
import { auditLog } from './audit.js';
import { recordGeminiWebToolUsage } from './gemini-usage-logger.js';
import { createCheckpoint, listCheckpoints, rollbackCheckpoint } from './checkpoints.js';
import { startJob, getJob, listJobs, stopJob } from './jobs.js';
import { MagpieHubClient, listMagpieSkills, readMagpieSkill } from './magpie-bridge.js';
import { sendMail, redactSmtpSecrets, isValidEmailAddress } from './mailer.js';
import {
  t3HandoffStart,
  t3ThreadList,
  t3ThreadSend,
  t3ThreadShow,
  t3ThreadRename,
  t3ThreadSettle
} from './t3-bridge.js';
import {
  orcaStatus,
  orcaHandoffStart,
  orcaSessionList,
  orcaSessionShow,
  orcaSessionSend,
  getOrcaAgentShow,
  getOrcaAgentRead
} from './orca-bridge.js';
import { ALLOWED_RESTART_APPS, restartLocalApp } from './local-app-restart.js';

let sharedMagpieClient = null;
let t3Monitor = null;
let orcaMonitor = null;
let geminiTaskManager = null;

export function attachT3NotificationMonitor(monitor) {
  t3Monitor = monitor;
}

export function attachOrcaNotificationMonitor(monitor) {
  orcaMonitor = monitor;
}

export function attachGeminiTaskManager(manager) {
  geminiTaskManager = manager;
}
function getMagpieClient(config) {
  if (!sharedMagpieClient) {
    sharedMagpieClient = new MagpieHubClient(config);
  }
  return sharedMagpieClient;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.cache',
  'coverage'
]);

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {})
  };
}

function isLikelyBinary(buf) {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function runGit(args, cwd, timeoutMs, maxOutputBytes) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: maxOutputBytes * 2,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: err.code ?? 1,
            output: truncateOutput((stderr || err.message || '').trim(), maxOutputBytes)
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          output: truncateOutput((stdout || '(no output)').trimEnd(), maxOutputBytes)
        });
      }
    );
  });
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSimpleGlob(name, pattern) {
  if (!pattern) return true;
  const regexStr = '^' + pattern.split('*').map(escapeRegExp).join('.*').replace(/\\\?/g, '.') + '$';
  return new RegExp(regexStr, 'i').test(name);
}

async function audited(toolName, targetSummary, extra, fn) {
  const start = Date.now();
  const clientId = extra?.authInfo?.clientId || 'unknown';
  try {
    const result = await fn();
    auditLog({
      event: 'tool_call',
      tool: toolName,
      clientId,
      target: targetSummary,
      status: result.isError ? 'error' : 'ok',
      durationMs: Date.now() - start
    });
    return result;
  } catch (err) {
    const msg = err?.message || String(err);
    const isDenied = msg.startsWith('Access denied') || msg.startsWith('Command blocked');
    auditLog({
      event: isDenied ? 'tool_denied' : 'tool_error',
      tool: toolName,
      clientId,
      target: targetSummary,
      error: msg,
      status: isDenied ? 'denied' : 'error',
      durationMs: Date.now() - start
    });
    return textResult(`Error: ${msg}`, true);
  }
}

const DEFAULT_REMINDER_RECIPIENT = '806073526@qq.com';
const MAX_REMINDER_SUBJECT_LENGTH = 200;
const MAX_REMINDER_BODY_LENGTH = 50000;

export function registerDevTools(rawServer, config) {
  const allowedRoots = canonicalizeRoots(config.allowedRoots);
  const server = {
    registerTool(name, definition, handler) {
      return rawServer.registerTool(name, definition, async (args, extra) => {
        let result;
        try {
          result = await handler(args, extra);
          return result;
        } catch (err) {
          result = textResult(`Error: ${err?.message || String(err)}`, true);
          throw err;
        } finally {
          recordGeminiWebToolUsage({ toolName: name, args, result, config });
        }
      });
    }
  };

  server.registerTool(
    'list_roots',
    {
      title: 'List Allowed Workspace Roots',
      description: 'List all whitelisted local code root directories and their top-level subdirectories.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async (_args, extra) =>
      audited('list_roots', 'roots', extra, async () => {
        const lines = [];
        for (const root of allowedRoots) {
          const exists = fs.existsSync(root);
          lines.push(`Root: ${root} (${exists ? 'exists' : 'missing'})`);
          if (exists) {
            const entries = fs.readdirSync(root, { withFileTypes: true })
              .filter((d) => !d.name.startsWith('.'))
              .slice(0, 60);
            for (const ent of entries) {
              const tag = ent.isDirectory() ? '[DIR]' : '[FILE]';
              lines.push(`  ${tag} ${path.join(root, ent.name)}`);
            }
          }
        }
        return textResult(truncateOutput(lines.join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'list_directory',
    {
      title: 'List Directory',
      description: 'List files and directories under a whitelisted path.',
      inputSchema: {
        path: z.string().describe('Absolute directory path inside allowed roots (e.g. E:\\selfWork)'),
        depth: z.number().int().min(1).max(3).optional().describe('Traversal depth (1-3, default 1)'),
        includeHidden: z.boolean().optional().describe('Include dotfiles/hidden entries (default false)'),
        limit: z.number().int().min(1).max(500).optional().describe('Max entries to return (default 200)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ path: dirPath, depth = 1, includeHidden = false, limit = 200 }, extra) =>
      audited('list_directory', dirPath, extra, async () => {
        const { resolved } = validatePath(dirPath, allowedRoots, { access: 'read' });
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) {
          return textResult(`Error: "${resolved}" is not a directory.`, true);
        }

        const out = [];
        let truncated = false;

        function walk(currentDir, currentDepth, indent) {
          if (out.length >= limit) {
            truncated = true;
            return;
          }
          const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.name.localeCompare(b.name);
          });

          for (const ent of entries) {
            if (out.length >= limit) {
              truncated = true;
              return;
            }
            if (!includeHidden && ent.name.startsWith('.')) continue;
            const full = path.join(currentDir, ent.name);
            if (isProtectedPath(full, { access: 'read' })) continue;
            let meta = '';
            if (ent.isFile()) {
              try {
                const st = fs.statSync(full);
                meta = ` (${st.size} B)`;
              } catch {
                // ignore
              }
            }
            out.push(`${indent}${ent.isDirectory() ? '[DIR] ' : '[FILE]'} ${ent.name}${meta}`);
            if (ent.isDirectory() && currentDepth < depth && !SKIP_DIRS.has(ent.name)) {
              walk(full, currentDepth + 1, indent + '  ');
            }
          }
        }

        walk(resolved, 1, '');
        if (truncated) {
          out.push(`\n... [truncated at ${limit} entries]`);
        }
        return textResult(truncateOutput(out.join('\n') || '(empty directory)', config.maxOutputBytes));
      })
  );

  server.registerTool(
    'find_files',
    {
      title: 'Find Files',
      description: 'Find files matching a filename/glob pattern within a whitelisted directory.',
      inputSchema: {
        rootPath: z.string().describe('Absolute directory path to search inside'),
        pattern: z.string().optional().describe('Filename glob or substring (e.g. "*.ts" or "package.json")'),
        maxResults: z.number().int().min(1).max(300).optional().describe('Maximum matching files (default 100)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ rootPath, pattern = '*', maxResults = 100 }, extra) =>
      audited('find_files', `${rootPath} (${pattern})`, extra, async () => {
        const { resolved } = validatePath(rootPath, allowedRoots, { access: 'read' });
        if (!fs.statSync(resolved).isDirectory()) {
          return textResult(`Error: "${resolved}" is not a directory.`, true);
        }

        const results = [];
        const useGlob = pattern.includes('*') || pattern.includes('?');
        const lowerSub = pattern.toLowerCase();
        const queue = [resolved];

        while (queue.length > 0 && results.length < maxResults) {
          const dir = queue.shift();
          let entries;
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const ent of entries) {
            if (results.length >= maxResults) break;
            const full = path.join(dir, ent.name);
            if (isProtectedPath(full, { access: 'read' })) continue;
            if (ent.isDirectory()) {
              if (!SKIP_DIRS.has(ent.name)) {
                queue.push(full);
              }
            } else if (ent.isFile()) {
              const matched = useGlob
                ? matchSimpleGlob(ent.name, pattern)
                : ent.name.toLowerCase().includes(lowerSub);
              if (matched) {
                results.push(full);
              }
            }
          }
        }

        const header = `Found ${results.length}${results.length >= maxResults ? '+' : ''} file(s) under ${resolved}:`;
        return textResult(truncateOutput([header, ...results].join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'search_code',
    {
      title: 'Search Code',
      description: 'Recursively search text or regex across source files in a whitelisted directory.',
      inputSchema: {
        rootPath: z.string().describe('Absolute directory path to search inside'),
        query: z.string().min(1).describe('Text or regular expression to search for'),
        isRegex: z.boolean().optional().describe('Treat query as regular expression (default false)'),
        caseSensitive: z.boolean().optional().describe('Case-sensitive search (default false)'),
        fileExtension: z.string().optional().describe('Filter by extension, e.g. ".ts" or "py"'),
        maxMatches: z.number().int().min(1).max(200).optional().describe('Max matching lines (default 60)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ rootPath, query, isRegex = false, caseSensitive = false, fileExtension, maxMatches = 60 }, extra) =>
      audited('search_code', `${rootPath} :: ${query}`, extra, async () => {
        const { resolved } = validatePath(rootPath, allowedRoots, { access: 'read' });
        if (!fs.statSync(resolved).isDirectory()) {
          return textResult(`Error: "${resolved}" is not a directory.`, true);
        }

        const extNorm = fileExtension
          ? (fileExtension.startsWith('.') ? fileExtension.toLowerCase() : `.${fileExtension.toLowerCase()}`)
          : null;

        let matcher;
        if (isRegex) {
          matcher = new RegExp(query, caseSensitive ? '' : 'i');
        } else {
          matcher = new RegExp(escapeRegExp(query), caseSensitive ? '' : 'i');
        }

        const matches = [];
        const queue = [resolved];
        let filesScanned = 0;
        const maxFileBytes = 1024 * 1024; // 1 MB per file

        while (queue.length > 0 && matches.length < maxMatches && filesScanned < 5000) {
          const dir = queue.shift();
          let entries;
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const ent of entries) {
            if (matches.length >= maxMatches) break;
            const full = path.join(dir, ent.name);
            if (isProtectedPath(full, { access: 'read' })) continue;
            if (ent.isDirectory()) {
              if (!SKIP_DIRS.has(ent.name)) {
                queue.push(full);
              }
              continue;
            }
            if (!ent.isFile()) continue;
            if (extNorm && path.extname(ent.name).toLowerCase() !== extNorm) continue;

            filesScanned += 1;
            try {
              const st = fs.statSync(full);
              if (st.size > maxFileBytes) continue;
              const buf = fs.readFileSync(full);
              if (isLikelyBinary(buf)) continue;

              const lines = buf.toString('utf8').split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (matcher.test(lines[i])) {
                  const preview = lines[i].length > 240 ? lines[i].slice(0, 240) + '...' : lines[i];
                  matches.push(`${full}:${i + 1}: ${preview}`);
                  if (matches.length >= maxMatches) break;
                }
              }
            } catch {
              // skip unreadable file
            }
          }
        }

        if (matches.length === 0) {
          return textResult(`No matches found for "${query}" in ${resolved} (scanned ${filesScanned} files).`);
        }
        return textResult(truncateOutput(matches.join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read File',
      description: 'Read a text file inside whitelisted roots with optional line range.',
      inputSchema: {
        path: z.string().describe('Absolute file path inside allowed roots'),
        startLine: z.number().int().min(1).optional().describe('1-based start line (default 1)'),
        endLine: z.number().int().min(1).optional().describe('1-based inclusive end line (default startLine + 299)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ path: filePath, startLine = 1, endLine }, extra) =>
      audited('read_file', filePath, extra, async () => {
        const { resolved } = validatePath(filePath, allowedRoots, { access: 'read' });
        if (!fs.existsSync(resolved)) {
          return textResult(`Error: File not found: ${resolved}`, true);
        }
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return textResult(`Error: Path is not a file: ${resolved}`, true);
        }
        if (st.size > 5 * 1024 * 1024) {
          return textResult(`Error: File is too large (${st.size} bytes > 5MB limit).`, true);
        }
        const buf = fs.readFileSync(resolved);
        if (isLikelyBinary(buf)) {
          return textResult(`Error: "${resolved}" appears to be a binary file.`, true);
        }

        const lines = buf.toString('utf8').split(/\r?\n/);
        const from = Math.max(1, startLine);
        const to = Math.min(lines.length, endLine ?? from + 299);
        const slice = [];
        for (let i = from; i <= to; i++) {
          slice.push(`${i}: ${lines[i - 1]}`);
        }
        const header = `File: ${resolved} (lines ${from}-${to} of ${lines.length})`;
        return textResult(truncateOutput(`${header}\n${slice.join('\n')}`, config.maxOutputBytes));
      })
  );

  server.registerTool(
    'write_file',
    {
      title: 'Write File',
      description: 'Create or overwrite a text file inside whitelisted roots.',
      inputSchema: {
        path: z.string().describe('Absolute file path inside allowed roots'),
        content: z.string().describe('Full text content to write'),
        overwrite: z.boolean().optional().describe('Allow overwriting an existing file (default false)'),
        createDirs: z.boolean().optional().describe('Create parent directories if missing (default true)')
      },
      annotations: { destructiveHint: false, idempotentHint: true }
    },
    async ({ path: filePath, content, overwrite = false, createDirs = true }, extra) =>
      audited('write_file', filePath, extra, async () => {
        const { resolved } = validatePath(filePath, allowedRoots);
        const exists = fs.existsSync(resolved);
        if (exists && !overwrite) {
          return textResult(`Error: File already exists and overwrite=false: ${resolved}`, true);
        }
        if (exists && fs.statSync(resolved).isDirectory()) {
          return textResult(`Error: Target path is a directory: ${resolved}`, true);
        }
        const parent = path.dirname(resolved);
        if (!fs.existsSync(parent)) {
          if (!createDirs) {
            return textResult(`Error: Parent directory does not exist: ${parent}`, true);
          }
          fs.mkdirSync(parent, { recursive: true });
        }
        const cp = createCheckpoint(resolved, 'write_file');
        fs.writeFileSync(resolved, content, 'utf8');
        return textResult(`Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${resolved} [checkpoint: ${cp.id}]`);
      })
  );

  server.registerTool(
    'edit_file',
    {
      title: 'Edit File',
      description: 'Replace an exact text match in an existing file inside whitelisted roots.',
      inputSchema: {
        path: z.string().describe('Absolute file path inside allowed roots'),
        oldText: z.string().min(1).describe('Exact existing text to replace'),
        newText: z.string().describe('Replacement text'),
        replaceAll: z.boolean().optional().describe('Replace all occurrences instead of requiring a unique match (default false)')
      },
      annotations: { destructiveHint: false }
    },
    async ({ path: filePath, oldText, newText, replaceAll = false }, extra) =>
      audited('edit_file', filePath, extra, async () => {
        const { resolved } = validatePath(filePath, allowedRoots);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          return textResult(`Error: File not found: ${resolved}`, true);
        }
        const original = fs.readFileSync(resolved, 'utf8');
        const count = original.split(oldText).length - 1;
        if (count === 0) {
          return textResult(`Error: oldText not found in ${resolved}`, true);
        }
        if (!replaceAll && count > 1) {
          return textResult(`Error: oldText matched ${count} times in ${resolved}; set replaceAll=true or provide more context.`, true);
        }
        const cp = createCheckpoint(resolved, 'edit_file');
        const updated = replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, newText);
        fs.writeFileSync(resolved, updated, 'utf8');
        return textResult(`Edited ${resolved} (${replaceAll ? count : 1} replacement(s)). [checkpoint: ${cp.id}]`);
      })
  );

  server.registerTool(
    'git_info',
    {
      title: 'Read-Only Git Info',
      description: 'Run read-only git inspection (status, log, diff, branch, show, remote) inside a whitelisted repository.',
      inputSchema: {
        repoPath: z.string().describe('Absolute path to a git repository inside allowed roots'),
        action: z.enum(['status', 'log', 'diff', 'branch', 'show', 'remote']).describe('Git read-only subcommand'),
        ref: z.string().optional().describe('Optional git ref/commit/range for log, diff, or show'),
        filePath: z.string().optional().describe('Optional relative file path inside repo'),
        limit: z.number().int().min(1).max(100).optional().describe('Commit count for log (default 15)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ repoPath, action, ref, filePath, limit = 15 }, extra) =>
      audited('git_info', `${repoPath} :: ${action}`, extra, async () => {
        const { resolved } = validatePath(repoPath, allowedRoots, { access: 'read' });
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return textResult(`Error: Repository directory not found: ${resolved}`, true);
        }
        if (ref && ref.startsWith('-')) {
          return textResult('Error: Invalid ref starting with "-".', true);
        }
        if (filePath) {
          validatePath(filePath, allowedRoots, { baseDir: resolved, access: 'read' });
        }

        let args;
        switch (action) {
          case 'status':
            args = ['status', '--short', '--branch'];
            break;
          case 'branch':
            args = ['branch', '-vv', '--all'];
            break;
          case 'remote':
            args = ['remote', '-v'];
            break;
          case 'log':
            args = ['log', `-${limit}`, '--oneline', '--decorate'];
            if (ref) args.push(ref);
            if (filePath) args.push('--', filePath);
            break;
          case 'diff':
            args = ['diff'];
            if (ref) args.push(ref);
            if (filePath) args.push('--', filePath);
            break;
          case 'show':
            args = ['show', '--stat', ref || 'HEAD'];
            if (filePath) args.push('--', filePath);
            break;
        }

        const res = await runGit(args, resolved, config.commandTimeoutMs, config.maxOutputBytes);
        return textResult(res.output, !res.ok);
      })
  );

  server.registerTool(
    'run_command',
    {
      title: 'Run Restricted Command',
      description: 'Execute a non-destructive development command inside a whitelisted working directory with timeout and output limits.',
      inputSchema: {
        cwd: z.string().describe('Absolute working directory inside allowed roots'),
        command: z.string().min(1).describe('Single-line shell command to run'),
        timeoutSeconds: z.number().int().min(1).max(60).optional().describe('Timeout in seconds (default 20, max 60)')
      },
      annotations: { destructiveHint: false }
    },
    async ({ cwd, command, timeoutSeconds }, extra) =>
      audited('run_command', `${cwd} :: ${command}`, extra, async () => {
        const safeCwd = validateCommand(command, cwd, allowedRoots);
        const timeoutMs = Math.min(
          (timeoutSeconds ?? Math.floor(config.commandTimeoutMs / 1000)) * 1000,
          config.maxCommandTimeoutMs
        );
        const result = await runGuardedCommand(command, safeCwd, timeoutMs, config.maxOutputBytes);
        const sections = [
          `Exit code: ${result.exitCode}${result.timedOut ? ' (TIMED OUT)' : ''}`,
          `CWD: ${safeCwd}`
        ];
        if (result.stdout) sections.push(`--- STDOUT ---\n${result.stdout}`);
        if (result.stderr) sections.push(`--- STDERR ---\n${result.stderr}`);
        return textResult(
          truncateOutput(sections.join('\n'), config.maxOutputBytes),
          result.exitCode !== 0
        );
      })
  );

  server.registerTool(
    'list_checkpoints',
    {
      title: 'List File Checkpoints',
      description: 'List automatic pre-edit file snapshots created by write_file, edit_file, or rollback.',
      inputSchema: {
        filePath: z.string().optional().describe('Optional path substring filter'),
        limit: z.number().int().min(1).max(100).optional().describe('Max checkpoints to list (default 20)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ filePath, limit = 20 }, extra) =>
      audited('list_checkpoints', filePath || 'all', extra, async () => {
        const items = listCheckpoints({ filePath, limit });
        if (items.length === 0) {
          return textResult('No checkpoints recorded yet.');
        }
        const lines = items.map(
          (c) =>
            `${c.id} | ${c.createdAt} | ${c.tool} | ${c.existed ? `${c.sizeBytes} B` : 'NEW_FILE'} | ${c.filePath}${c.rolledBackAt ? ` [rolledBackAt=${c.rolledBackAt}]` : ''}`
        );
        return textResult(truncateOutput(lines.join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'rollback_checkpoint',
    {
      title: 'Rollback File Checkpoint',
      description: 'Restore a file to its exact state before a previous write_file/edit_file checkpoint (or delete if newly created).',
      inputSchema: {
        checkpointId: z.string().min(1).describe('Checkpoint ID returned by write_file, edit_file, or list_checkpoints')
      },
      annotations: { destructiveHint: false }
    },
    async ({ checkpointId }, extra) =>
      audited('rollback_checkpoint', checkpointId, extra, async () => {
        const res = rollbackCheckpoint(checkpointId, validatePath, allowedRoots);
        const actionDesc = res.existedBefore
          ? `Restored ${res.restoredPath} from ${checkpointId}`
          : `Removed newly created file ${res.restoredPath} (did not exist before ${checkpointId})`;
        return textResult(`${actionDesc}. [reverseCheckpoint: ${res.reverseCheckpointId}]`);
      })
  );

  server.registerTool(
    'start_job',
    {
      title: 'Start Background Job',
      description: 'Run a guarded long-running command asynchronously in the background (avoids 60s RPC timeout). Use get_job to poll logs/status.',
      inputSchema: {
        cwd: z.string().describe('Absolute working directory inside allowed roots'),
        command: z.string().min(1).describe('Single-line shell command to run'),
        timeoutSeconds: z.number().int().min(1).max(900).optional().describe('Timeout in seconds (default 300, max 900)')
      },
      annotations: { destructiveHint: false }
    },
    async ({ cwd, command, timeoutSeconds }, extra) =>
      audited('start_job', `${cwd} :: ${command}`, extra, async () => {
        const job = startJob(
          {
            command,
            cwd,
            timeoutSeconds,
            clientId: extra?.authInfo?.clientId
          },
          allowedRoots
        );
        return textResult(
          `Started background job ${job.jobId} (PID=${job.pid}, timeout=${job.timeoutSeconds}s, cwd=${job.cwd}). Call get_job with jobId="${job.jobId}" to inspect progress.`
        );
      })
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get Background Job Status',
      description: 'Check status, exit code, duration, and recent output lines of an async background job.',
      inputSchema: {
        jobId: z.string().min(1).describe('Job ID returned by start_job'),
        tailLines: z.number().int().min(1).max(500).optional().describe('Trailing log lines to return (default 80)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ jobId, tailLines = 80 }, extra) =>
      audited('get_job', jobId, extra, async () => {
        const info = getJob(jobId, { tailLines, maxOutputBytes: config.maxOutputBytes });
        const summary = [
          `Job: ${info.id}`,
          `Status: ${info.status} (exitCode=${info.exitCode})`,
          `PID: ${info.pid} | Duration: ${info.durationMs}ms`,
          `CWD: ${info.cwd}`,
          `Command: ${info.command}`,
          `--- LOG TAIL (last ${tailLines} lines) ---`,
          info.logTail
        ].join('\n');
        return textResult(truncateOutput(summary, config.maxOutputBytes));
      })
  );

  server.registerTool(
    'list_jobs',
    {
      title: 'List Background Jobs',
      description: 'List recent background jobs started via start_job.',
      inputSchema: {
        status: z.enum(['running', 'finished', 'failed', 'timed_out', 'killed']).optional().describe('Optional status filter'),
        limit: z.number().int().min(1).max(100).optional().describe('Max jobs to return (default 20)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ status, limit = 20 }, extra) =>
      audited('list_jobs', status || 'all', extra, async () => {
        const items = listJobs({ status, limit });
        if (items.length === 0) {
          return textResult('No background jobs recorded in current server session.');
        }
        const lines = items.map(
          (j) => `${j.id} | ${j.status} (exit=${j.exitCode}) | ${j.durationMs}ms | ${j.cwd} | ${j.command}`
        );
        return textResult(truncateOutput(lines.join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'stop_job',
    {
      title: 'Stop Background Job',
      description: 'Terminate a running background job and its child process tree.',
      inputSchema: {
        jobId: z.string().min(1).describe('Job ID to terminate')
      },
      annotations: { destructiveHint: false }
    },
    async ({ jobId }, extra) =>
      audited('stop_job', jobId, extra, async () => {
        const res = stopJob(jobId);
        return textResult(`${res.jobId}: ${res.status} — ${res.message}`);
      })
  );

  server.registerTool(
    'magpie_list_tools',
    {
      title: 'List Magpie Hub Tools',
      description: 'Discover whitelisted tools on the local Magpie MCP Hub (codegraph, fastctx, magpie-memory, magpie-sessions, read-only dbhub-mysql, magpie-image, hz-autojs-device-mcp, hz-autojs-project-mcp, EvolTaskTools — ZenTao read/write, merge guard, onsite impact, cloud SQL, Wiki, Modao, APP debug, remote Java diag, and local pipeline control plane). Use filter to inspect full inputSchemas.',
      inputSchema: {
        filter: z.string().optional().describe('Optional keyword/prefix filter (e.g. "hz-autojs", "magpie-sessions", "device_screenshot")'),
        includeSchemas: z.boolean().optional().describe('Include full JSON inputSchema (default true when <=10 tools match, false for full list to avoid truncation)')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ filter, includeSchemas }, extra) =>
      audited('magpie_list_tools', filter || 'all', extra, async () => {
        const client = getMagpieClient(config);
        const tools = await client.listAllowedTools(filter);
        if (tools.length === 0) {
          return textResult('No matching tools found on Magpie Hub.');
        }
        const showSchemas = includeSchemas ?? tools.length <= 10;
        const lines = tools.map((t) => {
          const desc = (t.description || '').split(/\r?\n/)[0];
          if (showSchemas) {
            const schema = JSON.stringify(t.inputSchema || {});
            return `• ${t.name}\n  desc: ${desc}\n  inputSchema: ${schema}`;
          }
          const props = Object.keys(t.inputSchema?.properties || {});
          const req = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];
          const paramHint = props.length > 0
            ? props.map((p) => (req.includes(p) ? `${p}*` : p)).join(', ')
            : '(no params)';
          return `• ${t.name} — ${desc}\n  params: ${paramHint}`;
        });
        const header = `Magpie Hub allowed tools (${tools.length})${showSchemas ? '' : ' — pass filter="<name>" to view full inputSchema'}:\n`;
        return textResult(truncateOutput(header + lines.join('\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'magpie_call_tool',
    {
      title: 'Call Magpie Hub Tool',
      description: 'Invoke a whitelisted tool from local Magpie MCP Hub (call magpie_list_tools first to see names and schemas).',
      inputSchema: {
        toolName: z.string().min(1).describe('Exact tool name from magpie_list_tools (e.g. codegraph__codegraph_explore, magpie-memory__memory_search, hz-autojs-device-mcp__device_list, EvolTaskTools__search_work_items)'),
        arguments: z.record(z.string(), z.any()).optional().describe('JSON arguments object matching the tool inputSchema')
      },
      annotations: { destructiveHint: false }
    },
    async ({ toolName, arguments: toolArgs = {} }, extra) =>
      audited('magpie_call_tool', toolName, extra, async () => {
        const client = getMagpieClient(config);
        const res = await client.callAllowedTool(toolName, toolArgs, allowedRoots);
        return {
          content: res.content,
          ...(res.isError ? { isError: true } : {})
        };
      })
  );

  server.registerTool(
    'list_skills',
    {
      title: 'List Magpie Skills',
      description: 'List local workflow skills indexed by Magpie Skill Router (read-only).',
      inputSchema: {
        query: z.string().optional().describe('Optional keyword filter across skill name or description')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ query }, extra) =>
      audited('list_skills', query || 'all', extra, async () => {
        const skills = listMagpieSkills(config.magpieSkillsDir, query);
        if (skills.length === 0) {
          return textResult('No matching skills found.');
        }
        const lines = skills.map((s) => `• ${s.name}\n  ${s.description}`);
        return textResult(truncateOutput(lines.join('\n\n'), config.maxOutputBytes));
      })
  );

  server.registerTool(
    'read_skill',
    {
      title: 'Read Magpie Skill',
      description: 'Read a skill instruction file (SKILL.md or supporting doc) from the local Magpie skills library (read-only).',
      inputSchema: {
        skillName: z.string().min(1).describe('Skill name from list_skills (e.g. remote-java-diag, karpathy-coding-guidelines)'),
        relativePath: z.string().optional().describe('Relative path inside the skill folder (default "SKILL.md")')
      },
      annotations: { readOnlyHint: true }
    },
    async ({ skillName, relativePath = 'SKILL.md' }, extra) =>
      audited('read_skill', `${skillName}/${relativePath}`, extra, async () => {
        const content = readMagpieSkill(
          config.magpieSkillsDir,
          skillName,
          relativePath,
          config.maxOutputBytes
        );
        return textResult(content);
      })
  );

  server.registerTool(
    'send_reminder_email',
    {
      title: 'Send Reminder Email',
      description: `Send a plain-text reminder email via the configured local QQ SMTP relay (defaults to ${DEFAULT_REMINDER_RECIPIENT}).`,
      inputSchema: {
        subject: z
          .string()
          .trim()
          .min(1, 'Subject is required.')
          .max(MAX_REMINDER_SUBJECT_LENGTH, `Subject must be at most ${MAX_REMINDER_SUBJECT_LENGTH} characters.`)
          .describe(`Email subject (required, trimmed, max ${MAX_REMINDER_SUBJECT_LENGTH} characters)`),
        body: z
          .string()
          .min(1, 'Body is required.')
          .max(MAX_REMINDER_BODY_LENGTH, `Body must be at most ${MAX_REMINDER_BODY_LENGTH} characters.`)
          .refine((v) => v.trim().length > 0, 'Body must not be blank.')
          .describe(`Plain-text email body (required, max ${MAX_REMINDER_BODY_LENGTH} characters)`),
        to: z
          .string()
          .trim()
          .email('Recipient must be a valid email address.')
          .max(254, 'Recipient email address is too long.')
          .optional()
          .describe(`Optional recipient email address (defaults to ${DEFAULT_REMINDER_RECIPIENT})`)
      },
      annotations: { destructiveHint: false }
    },
    async ({ subject, body, to }, extra) => {
      const recipient = (to && to.trim()) || config.reminderEmailTo || DEFAULT_REMINDER_RECIPIENT;
      return audited('send_reminder_email', recipient, extra, async () => {
        const cleanSubject = String(subject ?? '').replace(/[\r\n]+/g, ' ').trim();
        if (!cleanSubject) {
          return textResult('Error: Subject is required.', true);
        }
        if (cleanSubject.length > MAX_REMINDER_SUBJECT_LENGTH) {
          return textResult(`Error: Subject must be at most ${MAX_REMINDER_SUBJECT_LENGTH} characters.`, true);
        }
        const cleanBody = String(body ?? '');
        if (!cleanBody.trim()) {
          return textResult('Error: Body is required.', true);
        }
        if (!isValidEmailAddress(recipient)) {
          return textResult('Error: Recipient must be a valid email address.', true);
        }

        const mailSender = typeof config?.sendMail === 'function' ? config.sendMail : sendMail;
        try {
          const result = await mailSender(config, {
            to: recipient,
            subject: cleanSubject,
            text: cleanBody
          });
          const smtpHost = result?.host || config?.smtp?.host || 'smtp.qq.com';
          const smtpPort = result?.port ?? config?.smtp?.port ?? 465;
          const smtpSecure = result?.secure ?? config?.smtp?.secure ?? true;
          const fromAddr = result?.from || config?.smtp?.from || config?.smtp?.user || '(configured sender)';
          const lines = [
            'Reminder email sent successfully.',
            `to: ${result?.to || recipient}`,
            `from: ${fromAddr}`,
            `subject: ${cleanSubject}`,
            `transport: ${smtpHost}:${smtpPort} (${smtpSecure ? 'SSL' : 'STARTTLS'})`
          ];
          if (result?.messageId) {
            lines.push(`messageId: ${result.messageId}`);
          }
          if (result?.fallbackFromError) {
            lines.push(`fallbackNote: ${redactSmtpSecrets(result.fallbackFromError, config)}`);
          }
          return textResult(redactSmtpSecrets(lines.join('\n'), config));
        } catch (err) {
          const safeMessage = redactSmtpSecrets(err?.message || String(err), config);
          return textResult(`Error: ${safeMessage}`, true);
        }
      });
    }
  );

  server.registerTool(
    'restart_local_app',
    {
      title: 'Restart Whitelisted Local App',
      description: `Strictly whitelisted restart/reload tool for local companion apps (${ALLOWED_RESTART_APPS.join(', ')}). Rejects any non-whitelisted app, path, or command. For "t3-usage-tray", optionally replaces dist/t3-usage-tray.exe from dist/t3-usage-tray-new.exe before restarting; for "local-dev-mcp", schedules a smooth restart via Windows Scheduled Task "\\SelfWork local-dev-mcp"; for "t3-gemini-bridge-extension" (alias "reload-extension"), pushes an in-process Chrome extension hot-reload SSE event and returns sseClients status without exposing localEventToken.`,
      inputSchema: {
        app: z.enum(ALLOWED_RESTART_APPS).describe('Whitelisted local app target: "t3-usage-tray", "local-dev-mcp", or "t3-gemini-bridge-extension" (alias "reload-extension")'),
        replaceFromNew: z.boolean().optional().describe('Only for "t3-usage-tray": overwrite dist/t3-usage-tray.exe with dist/t3-usage-tray-new.exe before restarting (default false)')
      },
      annotations: { destructiveHint: false }
    },
    async (args, extra) =>
      audited('restart_local_app', args?.app || 'unknown', extra, async () => {
        const result = await restartLocalApp(args, config);
        return textResult(JSON.stringify(result, null, 2));
      })
  );

  server.registerTool(
    'gemini_task_report',
    {
      title: 'Report Reverse-Dispatched Gemini Web Task Result',
      description: 'Report the structured completion or failure result for a locally reverse-dispatched Gemini Web task (origin: local_caller). Calling this marks the task terminal, prevents duplicate completion, wakes the originating local Orca/T3 session if configured, and advances the local dispatch queue.',
      inputSchema: {
        taskId: z.string().min(1).describe('Reverse-dispatched taskId injected in the prompt (e.g. gw_a1b2c3d4)'),
        status: z.enum(['completed', 'failed']).describe('Final task outcome: "completed" or "failed"'),
        summary: z.string().min(1).describe('Concise structured summary of what was accomplished, verified, or why it failed'),
        changedFiles: z.array(z.string()).optional().describe('Optional list of modified/created file paths'),
        error: z.string().optional().describe('Optional error message when status is "failed"')
      },
      annotations: { destructiveHint: false, idempotentHint: true }
    },
    async ({ taskId, status, summary, changedFiles = [], error = '' }, extra) =>
      audited('gemini_task_report', `${taskId} :: ${status}`, extra, async () => {
        const manager = config?.geminiTaskManager || geminiTaskManager;
        if (!manager) {
          throw new Error('GeminiTaskManager is not attached.');
        }
        const res = await manager.reportTask(taskId, { status, summary, changedFiles, error });
        if (!res.found) {
          return textResult(`Error: Reverse-dispatched task "${taskId}" not found.`, true);
        }
        if (res.duplicate) {
          return textResult(
            `Task ${taskId} was already finalized with status "${res.task.status}" (duplicate report ignored).`
          );
        }
        const lines = [
          `Recorded Gemini web task report.`,
          `taskId: ${res.task.taskId}`,
          `status: ${res.task.status}`,
          `changedFiles: ${res.task.changedFiles.length}`,
          res.callback?.notified ? `callerCallback: sent (${res.callback.channel})` : null,
          res.callback?.error ? `callerCallbackWarning: ${res.callback.error}` : null,
          Array.isArray(res.promoted) && res.promoted.length > 0
            ? `queuePromoted: ${res.promoted.map((t) => t.taskId).join(', ')}`
            : null
        ].filter(Boolean);
        return textResult(lines.join('\n'));
      })
  );

  // 云端网页端使用的 T3 编排工具与 Orca 编排工具并行挂载在公网 /mcp 端点。
  registerT3WebTools(server, config);
  registerOrcaWebTools(server, config);
}

function extractAndStripCbTagFallback(message) {
  const raw = String(message ?? '');
  const tagRegex = /\[cb:\s*([A-Za-z0-9._-]+)\s*\]/gi;
  let lastChatId = '';
  let match;
  while ((match = tagRegex.exec(raw)) !== null) {
    const seg = String(match[1] || '').trim();
    const cPrefixed = /^c_([0-9a-f]{16})$/i.exec(seg);
    lastChatId = cPrefixed ? cPrefixed[1] : seg;
  }
  if (!lastChatId) return { chatId: '', cleanMessage: raw };
  let cleanMessage = raw.replace(/[ \t\r\n]*\[cb:\s*[A-Za-z0-9._-]+\s*\][ \t]*$/i, '');
  cleanMessage = cleanMessage.replace(/[ \t]*\[cb:\s*[A-Za-z0-9._-]+\s*\][ \t]*/gi, ' ');
  cleanMessage = cleanMessage.replace(/[ \t]+\n/g, '\n').trimEnd();
  return { chatId: lastChatId, cleanMessage };
}

function registerT3WebTools(server, config) {
  const allowedRoots = canonicalizeRoots(config.allowedRoots);
  server.registerTool(
    't3_handoff_start',
    {
      title: 'Handoff Task to Local T3 Code',
      description: 'Create and immediately start a new thread in local T3 Code Desktop for a whitelisted project, handing off the agreed plan/context from Gemini Web.',
      inputSchema: {
        projectPath: z.string().describe('Absolute project path inside allowed roots (e.g. E:\\evolWork\\hnevol-ai or E:\\selfWork)'),
        message: z.string().min(1).describe('Full handoff prompt, context, requirements, and acceptance criteria for T3 Code'),
        title: z.string().optional().describe('Optional thread title (auto-generated if omitted)'),
        sourceChatId: z.string().optional().describe('Optional originating Gemini conversation ID (e.g. 08894afcab724d23) so callbacks strictly route back to this chat without guessing'),
        sourceUrl: z.string().optional().describe('Optional originating Gemini chat URL (e.g. https://gemini.google.com/app/08894afcab724d23)'),
        provider: z.string().optional().describe('Optional provider instance id (must pair with model)'),
        model: z.string().optional().describe('Optional model slug (must pair with provider)'),
        worktreeBase: z.string().optional().describe('Optional git ref/branch to run in an isolated worktree instead of the main checkout'),
        branch: z.string().optional().describe('Optional new branch name for the worktree (requires worktreeBase)')
      },
      annotations: { destructiveHint: false }
    },
    async (args, extra) =>
      audited('t3_handoff_start', `${args.projectPath} :: ${args.title || '(auto)'}`, extra, async () => {
        config.t3Monitor = t3Monitor || null;
        const requestDispatchedAt = new Date().toISOString();
        const extractTag = typeof config.extractAndStripCallbackTag === 'function'
          ? config.extractAndStripCallbackTag
          : extractAndStripCbTagFallback;
        const { chatId: tagChatId, cleanMessage } = extractTag(args.message);
        const ctx = config.resolveDispatchContext?.({
          dispatchedAt: requestDispatchedAt,
          sourceUrl: args.sourceUrl || '',
          sourceChatId: args.sourceChatId || tagChatId || '',
          message: args.message
        }) || { sourceUrl: '', sourceChatId: null, ambiguousSource: true, sourceOrigin: 'ambiguous' };
        const cleanArgs = {
          ...args,
          message: cleanMessage || args.message
        };
        const out = await t3HandoffStart(cleanArgs, config, allowedRoots);
        if (t3Monitor) {
          try {
            const match = /^threadId:\s*(\S+)/m.exec(out);
            const titleMatch = /^title:\s*(.+)$/m.exec(out);
            const threadId = match?.[1];
            if (threadId && threadId !== 'unknown') {
              let runId = null;
              let ordinal = null;
              try {
                const shown = await t3ThreadShow({ threadId, messages: 1 }, config);
                const runMatch = /latestRunId:\s*(\S+)/i.exec(shown);
                runId = runMatch?.[1] || null;
                const ordinalMatch = /:ordinal:(\d+)$/.exec(runId || '');
                if (ordinalMatch) ordinal = Number(ordinalMatch[1]);
              } catch {
                // best effort
              }
              const dispatchedAt = new Date().toISOString();
              const isAmbiguous = Boolean(ctx.ambiguousSource || !ctx.sourceUrl);
              t3Monitor.trackThread({
                threadId,
                projectPath: args.projectPath,
                title: titleMatch?.[1]?.trim() || args.title || '',
                runId,
                ordinal,
                sourceUrl: isAmbiguous ? '' : (ctx.sourceUrl || ''),
                sourceChatId: isAmbiguous ? null : (ctx.sourceChatId || ''),
                sourceTitle: isAmbiguous ? '' : (ctx.sourceTitle || ''),
                sourceOrigin: ctx.sourceOrigin || (isAmbiguous ? 'ambiguous' : 'legacy'),
                ambiguousSource: isAmbiguous
              });
              t3Monitor.publishDispatched?.({
                threadId,
                runId,
                title: titleMatch?.[1]?.trim() || args.title || '',
                dispatchedAt,
                sourceUrl: isAmbiguous ? '' : (ctx.sourceUrl || ''),
                sourceChatId: isAmbiguous ? null : (ctx.sourceChatId || ''),
                sourceHost: isAmbiguous ? '' : (ctx.sourceHost || ''),
                sourceOrigin: ctx.sourceOrigin || (isAmbiguous ? 'ambiguous' : 'legacy'),
                ambiguousSource: isAmbiguous
              });
              t3Monitor.scheduleScan(500);
            }
          } catch {
            // never break handoff on notification bookkeeping
          }
        }
        const finalText = ctx.ambiguousSource || !ctx.sourceUrl
          ? `${out}\n[Callback Notice] 未收到明确会话 ID（sourceChatId: null, ambiguousSource: true），回调将挂起等待确认（严禁猜测其他会话）。请在调用时传入 sourceChatId 或保留 [cb:<id>] 锚点。`
          : out;
        return textResult(finalText);
      })
  );

  server.registerTool(
    't3_thread_list',
    {
      title: 'List Local T3 Code Threads',
      description: 'List recent threads in local T3 Code Desktop for a whitelisted project.',
      inputSchema: {
        projectPath: z.string().describe('Absolute project path inside allowed roots'),
        status: z.enum(['idle', 'preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']).optional().describe('Optional status filter'),
        titleContains: z.string().optional().describe('Optional title keyword filter'),
        limit: z.number().int().min(1).max(50).optional().describe('Max threads to return (default 15)')
      },
      annotations: { readOnlyHint: true }
    },
    async (args, extra) =>
      audited('t3_thread_list', args.projectPath, extra, async () => {
        const out = await t3ThreadList(args, config, allowedRoots);
        return textResult(out);
      })
  );

  server.registerTool(
    't3_thread_send',
    {
      title: 'Send Message to T3 Code Thread',
      description: 'Append a follow-up prompt or clarification to an existing local T3 Code thread.',
      inputSchema: {
        threadId: z.string().min(1).describe('T3 Code threadId from t3_handoff_start or t3_thread_list'),
        message: z.string().min(1).describe('Follow-up message for the T3 Code agent'),
        delivery: z.enum(['follow', 'queue', 'steer', 'restart']).optional().describe(
          'How to deliver this message (default: follow). "follow" reads local T3 client-settings.json followUpBehavior: steer maps to mode "auto" (start when idle, steer when running); queue maps to "queue". "queue" waits for the current run to finish before starting the next run. "steer" immediately guides the currently running turn (only valid while running; idle threads may return thread_not_sendable). "restart" immediately interrupts the current run and restarts with this message (use for urgent correction or stopping).'
        ),
        sourceChatId: z.string().optional().describe('Optional originating Gemini conversation ID (e.g. 08894afcab724d23) to bind or update callback routing cleanly'),
        sourceUrl: z.string().optional().describe('Optional originating Gemini chat URL')
      },
      annotations: { destructiveHint: false }
    },
    async (args, extra) =>
      audited('t3_thread_send', args.threadId, extra, async () => {
        config.t3Monitor = t3Monitor || null;
        const requestDispatchedAt = new Date().toISOString();
        const extractTag = typeof config.extractAndStripCallbackTag === 'function'
          ? config.extractAndStripCallbackTag
          : extractAndStripCbTagFallback;
        const { chatId: tagChatId, cleanMessage } = extractTag(args.message);
        const ctx = config.resolveDispatchContext?.({
          dispatchedAt: requestDispatchedAt,
          sourceUrl: args.sourceUrl || '',
          sourceChatId: args.sourceChatId || tagChatId || '',
          message: args.message
        }) || { sourceUrl: '', sourceChatId: null, ambiguousSource: true, sourceOrigin: 'ambiguous' };
        const cleanArgs = {
          ...args,
          message: cleanMessage || args.message
        };
        const out = await t3ThreadSend(cleanArgs, config);
        let unresolvedNotice = false;
        if (t3Monitor) {
          try {
            t3Monitor.clearRoundMarker(args.threadId);
            let runId = null;
            let title = t3Monitor.state?.tracked?.[args.threadId]?.title || '';
            try {
              const jsonStart = out.indexOf('\n{');
              if (jsonStart >= 0) {
                const parsed = JSON.parse(out.slice(jsonStart + 1));
                runId = parsed?.runId || parsed?.latestRunId || parsed?.message?.runId || parsed?.run?.id || null;
                title = title || parsed?.title || parsed?.thread?.title || '';
              }
            } catch {
              // best effort
            }
            try {
              const shown = await t3ThreadShow({ threadId: args.threadId, messages: 1 }, config);
              if (!runId) runId = /latestRunId:\s*(\S+)/i.exec(shown)?.[1] || null;
              if (!title) title = /^Title:\s*(.+)$/m.exec(shown)?.[1]?.trim() || '';
            } catch {
              // best effort
            }
            const dispatchedAt = new Date().toISOString();
            const existingEntry = t3Monitor.state?.tracked?.[args.threadId];
            const hasExplicitOrUniqueSubmit = Boolean(
              ctx.sourceUrl
              && !ctx.ambiguousSource
              && (ctx.sourceOrigin === 'explicit' || ctx.sourceOrigin === 'submit-queue')
            );
            if (hasExplicitOrUniqueSubmit) {
              t3Monitor.trackThread({
                threadId: args.threadId,
                sourceUrl: ctx.sourceUrl,
                sourceChatId: ctx.sourceChatId || '',
                sourceTitle: ctx.sourceTitle || '',
                sourceOrigin: ctx.sourceOrigin,
                ambiguousSource: false,
                updateSource: true
              });
            } else if (!existingEntry?.sourceUrl) {
              unresolvedNotice = true;
              t3Monitor.trackThread({
                threadId: args.threadId,
                sourceUrl: '',
                sourceChatId: null,
                sourceOrigin: 'ambiguous',
                ambiguousSource: true
              });
            }
            const trackedEntry = t3Monitor.state?.tracked?.[args.threadId];
            const finalAmbiguous = Boolean(trackedEntry?.ambiguousSource && !trackedEntry?.sourceUrl);
            t3Monitor.publishDispatched?.({
              threadId: args.threadId,
              runId,
              title,
              dispatchedAt,
              sourceUrl: trackedEntry?.sourceUrl || '',
              sourceChatId: finalAmbiguous ? null : (trackedEntry?.sourceChatId || ''),
              sourceHost: trackedEntry?.sourceUrl ? (ctx.sourceHost || 'gemini.google.com') : '',
              sourceOrigin: trackedEntry?.sourceOrigin || ctx.sourceOrigin || 'ambiguous',
              ambiguousSource: finalAmbiguous
            });
            t3Monitor.scheduleScan(500);
          } catch {
            // never break send on notification bookkeeping
          }
        }
        const finalText = unresolvedNotice
          ? `${out}\n[Callback Notice] 未收到明确会话 ID（sourceChatId: null, ambiguousSource: true），回调将挂起等待确认，不会自动投递到其他会话。`
          : out;
        return textResult(finalText);
      })
  );

  server.registerTool(
    't3_thread_show',
    {
      title: 'Show T3 Code Thread Status & Messages',
      description: 'Inspect the current status and latest messages of a local T3 Code thread.',
      inputSchema: {
        threadId: z.string().min(1).describe('T3 Code threadId to inspect'),
        messages: z.number().int().min(1).max(20).optional().describe('How many recent messages to return (default 6)')
      },
      annotations: { readOnlyHint: true }
    },
    async (args, extra) =>
      audited('t3_thread_show', args.threadId, extra, async () => {
        const out = await t3ThreadShow(args, config);
        return textResult(out);
      })
  );

  server.registerTool(
    't3_thread_mark_done',
    {
      title: 'Mark T3 Code Thread as Done',
      description: 'Mark a local T3 Code thread as done (settle / "搞定"): removes it from the active workspace while keeping it recoverable. This is NOT delete and NOT archive. Uses the official T3 Code thread_organize settle action through the running T3 server; T3 UI updates live via its event stream. Restore with T3 Code\'s official "unsettle" action.',
      inputSchema: {
        threadId: z.string().min(1).describe('T3 Code threadId from t3_handoff_start or t3_thread_list')
      },
      annotations: { destructiveHint: false, idempotentHint: true }
    },
    async (args, extra) =>
      audited('t3_thread_mark_done', args.threadId, extra, async () => {
        const out = await t3ThreadSettle(args, config);
        return textResult(out);
      })
  );

  server.registerTool(
    't3_thread_rename',
    {
      title: 'Rename T3 Code Thread',
      description: 'Rename a local T3 Code thread to any non-empty title. No prefix format is enforced; surrounding whitespace is trimmed. Uses the official T3 Code thread_update rename action through the running T3 server; T3 UI updates live via its event stream.',
      inputSchema: {
        threadId: z.string().min(1).describe('T3 Code threadId from t3_handoff_start or t3_thread_list'),
        title: z.string().min(1).describe('New thread title (any non-empty string; trimmed)')
      },
      annotations: { destructiveHint: false, idempotentHint: true }
    },
    async (args, extra) =>
      audited('t3_thread_rename', args.threadId, extra, async () => {
        const out = await t3ThreadRename(args, config);
        return textResult(out);
      })
  );
}

async function captureOrcaBaseline(sessionId, config) {
  if (!sessionId) {
    return { baselineUpdatedAt: 0, baselineAssistantCount: 0, baselineLastAssistantHash: '' };
  }
  try {
    const [showRes, readRes] = await Promise.all([
      getOrcaAgentShow(sessionId, config).catch(() => null),
      getOrcaAgentRead(sessionId, config, { limit: 8 }).catch(() => null)
    ]);
    const place = Array.isArray(showRes?.places) ? showRes.places[0] : null;
    const entries = Array.isArray(readRes?.entries) ? readRes.entries : [];
    const assistants = entries.filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim());
    const lastText = assistants.length > 0 ? assistants[assistants.length - 1].text : (place?.lastAssistantMessage || '');
    const cryptoMod = await import('node:crypto');
    return {
      baselineUpdatedAt: Number(place?.updatedAt || 0),
      baselineAssistantCount: assistants.length,
      baselineLastAssistantHash: lastText
        ? cryptoMod.default.createHash('sha1').update(String(lastText)).digest('hex').slice(0, 12)
        : ''
    };
  } catch {
    return { baselineUpdatedAt: 0, baselineAssistantCount: 0, baselineLastAssistantHash: '' };
  }
}

function registerOrcaWebTools(server, config) {
  const allowedRoots = canonicalizeRoots(config.allowedRoots);

  server.registerTool(
    'orca_status',
    {
      title: 'Orca Runtime, Agents & Bots Status',
      description: 'Inspect local Orca Desktop runtime health, installed agents, registered worktrees, Chinese Bot cluster, and Bot Groups summary.',
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async (_args, extra) =>
      audited('orca_status', 'status', extra, async () => {
        const out = await orcaStatus(config);
        return textResult(out);
      })
  );

  server.registerTool(
    'orca_handoff_start',
    {
      title: 'Handoff Task to Local Orca Bot, Group, or Agent',
      description: 'Dispatch a task from Gemini Web to local Orca Desktop in either Bot/Group mode (e.g. bot="技术组长" or group="Evol 研发团队") or Agent Worktree mode (projectPath + agent + optional model/worktreeName). Supports sourceChatId / sourceUrl / [cb:<id>] callback routing with strict fail-closed protection.',
      inputSchema: {
        message: z.string().min(1).describe('Full task prompt, context, and acceptance criteria to send to Orca'),
        bot: z.string().optional().describe('Target Orca Bot name or ID (e.g. "技术组长", "技术总监", "前端工程师", "后端工程师", "产品经理", "测试工程师")'),
        group: z.string().optional().describe('Target Orca Bot Group name or ID (e.g. "Evol 研发团队")'),
        chatId: z.string().optional().describe('Optional specific chat ID for Bot mode'),
        newChat: z.boolean().optional().describe('Start a new Bot chat instead of Home Chat in Bot mode (default false)'),
        projectPath: z.string().optional().describe('Absolute project path inside allowed roots for Agent Worktree mode (e.g. E:\\evolWork)'),
        agent: z.string().optional().describe('Agent CLI id for Worktree mode (e.g. "antigravity", "codex", "gemini"; defaults to Orca default)'),
        model: z.string().optional().describe('Optional provider model id for Worktree mode'),
        effort: z.string().optional().describe('Optional reasoning effort for Worktree mode (requires model)'),
        worktreeName: z.string().optional().describe('Optional new worktree name to create via orca worktree create (Worktree mode)'),
        baseBranch: z.string().optional().describe('Optional base branch ref when creating a new worktree'),
        surface: z.enum(['chat', 'terminal']).optional().describe('Optional launch surface override in Worktree mode'),
        title: z.string().optional().describe('Optional short title/subject for callback labeling or new Bot chat'),
        steer: z.boolean().optional().describe('Steer a busy Bot/Group chat (--now) instead of queueing (default false)'),
        sourceChatId: z.string().optional().describe('Optional originating Gemini conversation ID so completion callbacks strictly route back to this chat'),
        sourceUrl: z.string().optional().describe('Optional originating Gemini chat URL')
      },
      annotations: { destructiveHint: false }
    },
    async (args, extra) =>
      audited('orca_handoff_start', args.group || args.bot || args.projectPath || 'orca', extra, async () => {
        const requestDispatchedAt = new Date().toISOString();
        const extractTag = typeof config.extractAndStripCallbackTag === 'function'
          ? config.extractAndStripCallbackTag
          : extractAndStripCbTagFallback;
        const { chatId: tagChatId, cleanMessage } = extractTag(args.message);
        const ctx = config.resolveDispatchContext?.({
          dispatchedAt: requestDispatchedAt,
          sourceUrl: args.sourceUrl || '',
          sourceChatId: args.sourceChatId || tagChatId || '',
          message: args.message
        }) || { sourceUrl: '', sourceChatId: null, ambiguousSource: true, sourceOrigin: 'ambiguous' };
        const cleanArgs = {
          ...args,
          message: cleanMessage || args.message
        };

        const result = await orcaHandoffStart(cleanArgs, config, allowedRoots);
        const isAmbiguous = Boolean(ctx.ambiguousSource || !ctx.sourceUrl || !ctx.sourceChatId);

        if (orcaMonitor && result?.meta?.sessionId) {
          try {
            const baseline = result.meta.method === 'agent.send'
              ? { baselineUpdatedAt: 0, baselineAssistantCount: 0, baselineLastAssistantHash: '' }
              : await captureOrcaBaseline(result.meta.sessionId, config);
            const tracked = orcaMonitor.trackDispatch({
              sessionId: result.meta.sessionId,
              requestId: result.meta.requestId || null,
              method: result.meta.method || '',
              botName: result.meta.botName || '',
              groupName: result.meta.groupName || '',
              agent: result.meta.agent || '',
              projectPath: result.meta.projectPath || '',
              title: result.meta.title || args.title || '',
              sourceUrl: isAmbiguous ? '' : (ctx.sourceUrl || ''),
              sourceChatId: isAmbiguous ? null : (ctx.sourceChatId || ''),
              sourceTitle: isAmbiguous ? '' : (ctx.sourceTitle || ''),
              sourceOrigin: ctx.sourceOrigin || (isAmbiguous ? 'ambiguous' : 'explicit'),
              ambiguousSource: isAmbiguous,
              updateSource: !isAmbiguous,
              ...baseline
            });
            orcaMonitor.publishDispatched?.({
              sessionId: result.meta.sessionId,
              turnId: tracked?.pendingTurn?.turnId || result.meta.requestId || null,
              title: result.meta.title || args.title || '',
              dispatchedAt: new Date().toISOString(),
              sourceUrl: isAmbiguous ? '' : (ctx.sourceUrl || ''),
              sourceChatId: isAmbiguous ? null : (ctx.sourceChatId || ''),
              sourceHost: isAmbiguous ? '' : (ctx.sourceHost || 'gemini.google.com'),
              sourceOrigin: ctx.sourceOrigin || (isAmbiguous ? 'ambiguous' : 'explicit'),
              ambiguousSource: isAmbiguous
            });
          } catch {
            // Never break handoff on callback bookkeeping
          }
        }

        const finalText = isAmbiguous
          ? `${result.text}\n[Callback Notice] 未收到明确会话 ID（sourceChatId: null, ambiguousSource: true），本次 Orca 派发不会自动回调到任何网页会话（严禁盲猜会话）。请在调用时传入 sourceChatId 或保留 [cb:<id>] 锚点。`
          : result.text;
        return textResult(finalText);
      })
  );

  server.registerTool(
    'orca_session_list',
    {
      title: 'List Local Orca Bot Chats & Agent Sessions',
      description: 'List Orca Bot Groups, Bot chats, and active Agent worktree sessions with optional bot, group, or projectPath filters.',
      inputSchema: {
        bot: z.string().optional().describe('Optional Bot name or ID filter (e.g. "技术组长")'),
        group: z.string().optional().describe('Optional Bot Group name or ID filter (e.g. "Evol 研发团队")'),
        projectPath: z.string().optional().describe('Optional whitelisted project path filter for worktree agent sessions'),
        includeClosed: z.boolean().optional().describe('Include closed bot chats (default false)'),
        limit: z.number().int().min(1).max(100).optional().describe('Max sessions per section (default 30)')
      },
      annotations: { readOnlyHint: true }
    },
    async (args, extra) =>
      audited('orca_session_list', args.bot || args.group || args.projectPath || 'all', extra, async () => {
        const out = await orcaSessionList(args, config, allowedRoots);
        return textResult(out);
      })
  );

  server.registerTool(
    'orca_session_show',
    {
      title: 'Show Orca Session Status & Latest Replies',
      description: 'Inspect the latest state and recent conversation entries of an Orca Bot chat, Group responder session, or Agent worktree session.',
      inputSchema: {
        sessionId: z.string().optional().describe('Orca session ID (orca_session_id:<id> or bare <id>, or Bot/Group name)'),
        bot: z.string().optional().describe('Optional Bot name (resolves to its Home Chat when sessionId is omitted)'),
        group: z.string().optional().describe('Optional Group name (resolves to its default responder session when sessionId is omitted)'),
        limit: z.number().int().min(1).max(100).optional().describe('How many recent entries to return (default 12)')
      },
      annotations: { readOnlyHint: true }
    },
    async (args, extra) =>
      audited('orca_session_show', args.sessionId || args.group || args.bot || 'unknown', extra, async () => {
        const out = await orcaSessionShow(args, config);
        return textResult(out);
      })
  );

  server.registerTool(
    'orca_session_send',
    {
      title: 'Send Follow-up to Orca Session',
      description: 'Send a follow-up instruction to an existing Orca Bot chat, Group responder session, or Agent session. Supports sourceChatId / sourceUrl / [cb:<id>] callback binding.',
      inputSchema: {
        sessionId: z.string().optional().describe('Target Orca session ID (orca_session_id:<id>, bare <id>, or terminal handle)'),
        bot: z.string().optional().describe('Optional Bot name (alternative to sessionId; targets its Home Chat or its session in group)'),
        group: z.string().optional().describe('Optional Group name (alternative to sessionId; targets default responder or specified bot in that group)'),
        message: z.string().min(1).describe('Follow-up instruction for Orca'),
        steer: z.boolean().optional().describe('Steer the currently running turn (--now / --interrupt) instead of queueing (default false)'),
        sourceChatId: z.string().optional().describe('Optional originating Gemini conversation ID to bind or update callback routing'),
        sourceUrl: z.string().optional().describe('Optional originating Gemini chat URL')
      },
      annotations: { destructiveHint: false }
    },
    async (args, extra) =>
      audited('orca_session_send', args.sessionId || args.group || args.bot || 'unknown', extra, async () => {
        const requestDispatchedAt = new Date().toISOString();
        const extractTag = typeof config.extractAndStripCallbackTag === 'function'
          ? config.extractAndStripCallbackTag
          : extractAndStripCbTagFallback;
        const { chatId: tagChatId, cleanMessage } = extractTag(args.message);
        const ctx = config.resolveDispatchContext?.({
          dispatchedAt: requestDispatchedAt,
          sourceUrl: args.sourceUrl || '',
          sourceChatId: args.sourceChatId || tagChatId || '',
          message: args.message
        }) || { sourceUrl: '', sourceChatId: null, ambiguousSource: true, sourceOrigin: 'ambiguous' };
        const cleanArgs = {
          ...args,
          message: cleanMessage || args.message
        };

        const result = await orcaSessionSend(cleanArgs, config);
        let unresolvedNotice = false;

        if (orcaMonitor && result?.meta?.sessionId) {
          try {
            const sid = result.meta.sessionId;
            const existingEntry = orcaMonitor.state?.tracked?.[sid];
            const hasExplicitOrUniqueSubmit = Boolean(
              ctx.sourceUrl
              && ctx.sourceChatId
              && !ctx.ambiguousSource
              && (ctx.sourceOrigin === 'explicit' || ctx.sourceOrigin === 'submit-queue')
            );
            const hasAnchoredExisting = Boolean(
              existingEntry?.sourceUrl
              && existingEntry?.sourceChatId
              && !existingEntry?.ambiguousSource
            );
            const baseline = result.meta.method === 'agent.send'
              ? { baselineUpdatedAt: 0, baselineAssistantCount: 0, baselineLastAssistantHash: '' }
              : await captureOrcaBaseline(sid, config);

            let tracked;
            if (hasExplicitOrUniqueSubmit) {
              tracked = orcaMonitor.trackDispatch({
                sessionId: sid,
                requestId: result.meta.requestId || null,
                method: result.meta.method || '',
                botName: result.meta.botName || '',
                groupName: result.meta.groupName || '',
                agent: result.meta.agent || '',
                title: result.meta.title || '',
                sourceUrl: ctx.sourceUrl,
                sourceChatId: ctx.sourceChatId,
                sourceTitle: ctx.sourceTitle || '',
                sourceOrigin: ctx.sourceOrigin,
                ambiguousSource: false,
                updateSource: true,
                ...baseline
              });
            } else if (hasAnchoredExisting) {
              tracked = orcaMonitor.trackDispatch({
                sessionId: sid,
                requestId: result.meta.requestId || null,
                method: result.meta.method || '',
                botName: result.meta.botName || '',
                groupName: result.meta.groupName || '',
                agent: result.meta.agent || '',
                title: result.meta.title || '',
                sourceUrl: existingEntry.sourceUrl,
                sourceChatId: existingEntry.sourceChatId,
                sourceTitle: existingEntry.sourceTitle || '',
                sourceOrigin: existingEntry.sourceOrigin || 'explicit',
                ambiguousSource: false,
                updateSource: false,
                ...baseline
              });
            } else {
              unresolvedNotice = true;
              tracked = orcaMonitor.trackDispatch({
                sessionId: sid,
                requestId: result.meta.requestId || null,
                method: result.meta.method || '',
                botName: result.meta.botName || '',
                groupName: result.meta.groupName || '',
                agent: result.meta.agent || '',
                title: result.meta.title || '',
                sourceUrl: '',
                sourceChatId: null,
                sourceOrigin: 'ambiguous',
                ambiguousSource: true,
                ...baseline
              });
            }

            const finalAmbiguous = Boolean(tracked?.ambiguousSource || !tracked?.sourceUrl || !tracked?.sourceChatId);
            orcaMonitor.publishDispatched?.({
              sessionId: sid,
              turnId: tracked?.pendingTurn?.turnId || result.meta.requestId || null,
              title: tracked?.title || result.meta.title || '',
              dispatchedAt: new Date().toISOString(),
              sourceUrl: finalAmbiguous ? '' : tracked.sourceUrl,
              sourceChatId: finalAmbiguous ? null : tracked.sourceChatId,
              sourceHost: finalAmbiguous ? '' : (ctx.sourceHost || 'gemini.google.com'),
              sourceOrigin: tracked?.sourceOrigin || ctx.sourceOrigin || 'ambiguous',
              ambiguousSource: finalAmbiguous
            });
          } catch {
            // Never break send on callback bookkeeping
          }
        } else if (ctx.ambiguousSource || !ctx.sourceUrl || !ctx.sourceChatId) {
          unresolvedNotice = true;
        }

        const finalText = unresolvedNotice
          ? `${result.text}\n[Callback Notice] 未收到明确会话 ID（sourceChatId: null, ambiguousSource: true），本次续发不会自动回调到其他网页会话。请在调用时传入 sourceChatId 或保留 [cb:<id>] 锚点。`
          : result.text;
        return textResult(finalText);
      })
  );
}

// 仅挂载在本机 /local/mcp 端点：T3 agent 用的结果回推标记工具。
export function registerT3Tools(server, config) {
  server.registerTool(
    't3_reply_web',
    {
      title: 'Reply T3 Result to Gemini Web',
      description: 'Explicitly mark the current run as one whose result should be pushed to the bound Gemini web page. Use only when the user explicitly asked for the result to be sent/delivered to the web page (e.g. "发给网页端", "通知 Gemini", or a [NOTIFY_WEB]/[CALLBACK_GEMINI] marker). Do not call this for ordinary desktop chat turns. Call it before ending the run; the monitor will then broadcast the normal [T3回调] event when the run completes.',
      inputSchema: {
        threadId: z.string().min(1).describe('Current T3 Code threadId'),
        runId: z.string().optional().describe('Optional current runId (defaults to the latest run of threadId)')
      },
      annotations: { destructiveHint: false }
    },
    async ({ threadId, runId }, extra) =>
      audited('t3_reply_web', threadId, extra, async () => {
        if (!t3Monitor) {
          throw new Error('T3 monitor is not attached.');
        }
        const ok = t3Monitor.markNotifyWeb(threadId, runId || null);
        if (!ok) {
          return textResult(`No tracked run matched threadId="${threadId}". Ask the user to enable/rebind tracking first, or call t3_thread_send to start an MCP-origin run.`);
        }
        t3Monitor.scheduleScan(300);
        return textResult(`Marked thread ${threadId} for Gemini web callback. The result will be pushed when this run completes/waiting/fails.`);
      })
  );
}
