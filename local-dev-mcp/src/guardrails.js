import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { BASE_DIR, DATA_DIR, LOGS_DIR } from './config.js';

const IS_WIN = process.platform === 'win32';

const EVOL_MERGE_GUARD_TEMP_DIR_NAME = 'EvolMergeGuard-MCP';

function normCmp(p) {
  return IS_WIN ? p.toLowerCase() : p;
}

export function canonicalizeRoots(allowedRoots) {
  const roots = [];
  for (const r of allowedRoots) {
    const resolved = resolveWithDeepestRealpath(r);
    if (!roots.some((root) => isSamePath(root, resolved))) {
      roots.push(resolved);
    }
  }
  return roots;
}

function isSamePath(a, b) {
  return normCmp(path.resolve(a)) === normCmp(path.resolve(b));
}

export function getReadOnlyAllowedRoots() {
  const tempRoot = path.join(os.tmpdir(), EVOL_MERGE_GUARD_TEMP_DIR_NAME);
  const roots = [];
  let nativeRealTempRoot = null;
  try {
    nativeRealTempRoot = fs.realpathSync.native(tempRoot);
  } catch {
    // 临时目录尚未创建时，仍保留基于 os.tmpdir() 的候选根目录。
  }
  for (const candidate of [tempRoot, nativeRealTempRoot]) {
    if (!candidate) continue;
    if (!roots.some((root) => isSamePath(root, candidate))) {
      roots.push(candidate);
    }
  }
  return roots;
}

function resolveWithDeepestRealpath(targetPath) {
  const abs = path.resolve(targetPath);
  const parts = [];
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      const realBase = fs.realpathSync.native(cur);
      return parts.length > 0 ? path.join(realBase, ...parts.reverse()) : realBase;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return abs;
    }
    parts.push(path.basename(cur));
    cur = parent;
  }
}

export function isInsideRoot(targetPath, rootPath) {
  const t = normCmp(path.resolve(targetPath));
  const r = normCmp(path.resolve(rootPath));
  if (t === r) return true;
  const rPrefix = r.endsWith(path.sep) ? r : r + path.sep;
  return t.startsWith(rPrefix);
}

const REPO_ROOT_DIR = path.resolve(BASE_DIR, '..');
const LOCAL_SRC_DIR = path.join(BASE_DIR, 'src');
const LOCAL_CONFIG_JS = path.join(LOCAL_SRC_DIR, 'config.js');
const FRPC_DIR = path.join(REPO_ROOT_DIR, 'frpc');
const FRPC_TOML = path.join(FRPC_DIR, 'frpc.toml');
const FRPC_LOGS_DIR = path.join(FRPC_DIR, 'logs');

const STRICT_SENSITIVE_DIRS = [
  DATA_DIR,
  LOGS_DIR,
  FRPC_LOGS_DIR
];

const STRICT_SENSITIVE_FILES = [
  LOCAL_CONFIG_JS,
  FRPC_TOML
];

const READ_ONLY_PROTECTED_DIRS = [
  BASE_DIR,
  FRPC_DIR
];

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template)$/i;
const SENSITIVE_CREDENTIAL_EXT_RE = /\.(key|pem|p12|pfx|jks|kdbx)$/i;

export function isSensitivePath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (STRICT_SENSITIVE_DIRS.some((dir) => isInsideRoot(resolved, dir))) {
    return true;
  }
  if (STRICT_SENSITIVE_FILES.some((file) => isSamePath(resolved, file))) {
    return true;
  }
  const base = path.basename(resolved).toLowerCase();
  if (base === 'auth-state.json' || base === 'orca-runtime.json') {
    return true;
  }
  if ((base === '.env' || base.startsWith('.env.')) && !SAFE_ENV_TEMPLATE_RE.test(base)) {
    return true;
  }
  if (SENSITIVE_CREDENTIAL_EXT_RE.test(base)) {
    return true;
  }
  return false;
}

export function isWriteProtectedPath(targetPath) {
  const resolved = path.resolve(targetPath);
  return READ_ONLY_PROTECTED_DIRS.some((dir) => isInsideRoot(resolved, dir));
}

export function isProtectedPath(targetPath, options = {}) {
  const access = options?.access === 'read' ? 'read' : 'write';
  if (isSensitivePath(targetPath)) {
    return true;
  }
  if (access !== 'read' && isWriteProtectedPath(targetPath)) {
    return true;
  }
  return false;
}

export function validatePath(inputPath, allowedRoots, options = {}) {
  const { allowProtected = false, baseDir = null, readOnly = false, access = null } = options;
  const effectiveAccess = access === 'read' || access === 'write'
    ? access
    : (readOnly ? 'read' : 'write');
  if (!inputPath || typeof inputPath !== 'string') {
    throw new Error('Path must be a non-empty string.');
  }

  const trimmed = inputPath.trim();
  if (trimmed.includes('\0')) {
    throw new Error('Invalid null byte in path.');
  }

  let candidate = trimmed;
  if (!path.isAbsolute(candidate)) {
    if (baseDir) {
      candidate = path.resolve(baseDir, candidate);
    } else {
      throw new Error(
        `Relative path "${trimmed}" is ambiguous across multiple workspace roots. Please pass an absolute path inside: ${allowedRoots.join(', ')}`
      );
    }
  }

  const existsBeforeResolve = fs.existsSync(candidate);
  const realTarget = resolveWithDeepestRealpath(candidate);
  const candidateRoots = readOnly
    ? [...allowedRoots, ...getReadOnlyAllowedRoots()]
    : allowedRoots;
  const canonicalRoots = canonicalizeRoots(candidateRoots);

  const matchedRoot = canonicalRoots.find((root) => isInsideRoot(realTarget, root));
  if (!matchedRoot) {
    throw new Error(
      `Access denied: "${inputPath}" resolves outside allowed workspace roots (${canonicalizeRoots(allowedRoots).join(', ')}).`
    );
  }

  const readOnlyTempRoots = readOnly ? canonicalizeRoots(getReadOnlyAllowedRoots()) : [];
  const isInsideReadOnlyTemp = readOnlyTempRoots.some((root) => isInsideRoot(realTarget, root));
  if (isInsideReadOnlyTemp && !existsBeforeResolve) {
    throw new Error(`Access denied: "${inputPath}" does not exist; read-only temp roots only allow existing files.`);
  }

  if (!allowProtected && isProtectedPath(realTarget, { access: effectiveAccess })) {
    if (effectiveAccess !== 'read' && !isSensitivePath(realTarget) && isWriteProtectedPath(realTarget)) {
      throw new Error(`Access denied: "${inputPath}" is read-only protected (writes are not permitted).`);
    }
    throw new Error(`Access denied: "${inputPath}" points to protected server credentials/configuration.`);
  }

  return {
    resolved: realTarget,
    root: matchedRoot
  };
}

const FORBIDDEN_COMMAND_PATTERNS = [
  { re: /\b(format|diskpart|bcdedit|sfc|chkdsk|shutdown|restart-computer|stop-computer|logoff)\b/i, reason: 'system/power/disk administration command' },
  { re: /\b(reg(\.exe)?|sc(\.exe)?|schtasks(\.exe)?|netsh|wmic|takeown|icacls|cipher|runas|psexec|certutil|bitsadmin)\b/i, reason: 'privileged Windows administration utility' },
  { re: /\bnet\s+(user|localgroup|group|accounts|share)\b/i, reason: 'Windows account/share modification' },
  { re: /\b(register-scheduledtask|new-scheduledtask|unregister-scheduledtask|set-executionpolicy)\b/i, reason: 'PowerShell task/policy modification' },
  { re: /\b(iex|invoke-expression|invoke-webrequest|invoke-restmethod|start-process)\b/i, reason: 'dynamic execution / process detachment / remote fetch' },
  { re: /(^|\s)(iwr|irm)\b/i, reason: 'PowerShell web request alias' },
  { re: /-(enc|encodedcommand)\b/i, reason: 'encoded PowerShell command' },
  { re: /\b(rm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r)\b/i, reason: 'recursive force deletion (rm -rf)' },
  { re: /\b(rmdir|rd)\s+[^\n]*\/s\b/i, reason: 'recursive directory deletion (rmdir /s)' },
  { re: /\b(del|erase)\s+[^\n]*\/s\b/i, reason: 'recursive file deletion (del /s)' },
  { re: /\bremove-item\b[^\n]*(-recurse|-r\b)/i, reason: 'recursive PowerShell deletion' },
  { re: /\\\\[a-z0-9_.-]+\\/i, reason: 'UNC network path' },
  { re: /\$env:|%[a-z0-9_]+%/i, reason: 'environment variable expansion' },
  { re: /local-dev-mcp|frpc\.toml|auth-state\.json|orca-runtime\.json/i, reason: 'protected credential/config path reference' },
  { re: /(^|[\s"'\\/])\.env(\.[a-z0-9_-]+)?(?=$|[\s"'])/i, reason: 'environment secret file (.env) reference' },
  { re: /(^|[\s"'\\/])[^\s"'\\/]+\.(key|pem|p12|pfx|jks|kdbx)(?=$|[\s"'])/i, reason: 'private key/certificate file reference' }
];

export function validateCommand(command, cwd, allowedRoots) {
  if (!command || typeof command !== 'string' || !command.trim()) {
    throw new Error('Command must be a non-empty string.');
  }
  if (command.length > 4096) {
    throw new Error('Command exceeds maximum length of 4096 characters.');
  }
  if (/[\r\n\0]/.test(command)) {
    throw new Error('Multi-line commands or null bytes are not permitted.');
  }

  const { resolved: safeCwd } = validatePath(cwd, allowedRoots);
  if (!fs.existsSync(safeCwd) || !fs.statSync(safeCwd).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${safeCwd}`);
  }

  for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
    if (rule.re.test(command)) {
      throw new Error(`Command blocked by guardrail (${rule.reason}).`);
    }
  }

  // Block drive-letter references outside allowed roots (e.g. C:\, D:\)
  const driveMatches = command.match(/[A-Za-z]:[\\/][^\s"'`;&|<>]*/g) || [];
  const canonicalRoots = canonicalizeRoots(allowedRoots);
  for (const dm of driveMatches) {
    const resolvedArg = resolveWithDeepestRealpath(dm);
    const allowed = canonicalRoots.some((root) => isInsideRoot(resolvedArg, root));
    if (!allowed || isProtectedPath(resolvedArg)) {
      throw new Error(`Command blocked: path argument "${dm}" is outside allowed workspace roots or protected.`);
    }
  }

  // Also block bare drive references like "C:" or "D:"
  const bareDrives = command.match(/\b([A-Za-z]):/g) || [];
  const allowedDrives = new Set(canonicalRoots.map((r) => path.parse(r).root.slice(0, 2).toLowerCase()));
  for (const bd of bareDrives) {
    if (!allowedDrives.has(bd.toLowerCase())) {
      throw new Error(`Command blocked: drive "${bd}" is outside allowed workspace roots.`);
    }
  }

  return safeCwd;
}

export function truncateOutput(text, maxBytes = 65536) {
  if (!text) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return `${sliced}\n\n... [output truncated at ${maxBytes} bytes; total ${buf.length} bytes]`;
}

export function killProcessTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

export function runGuardedCommand(command, cwd, timeoutMs, maxOutputBytes) {
  return new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', command], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        CI: '1'
      }
    });

    let stdoutChunks = [];
    let stderrChunks = [];
    let totalBytes = 0;
    const captureCap = maxOutputBytes * 2;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (totalBytes < captureCap) {
        stdoutChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (totalBytes < captureCap) {
        stderrChunks.push(chunk);
        totalBytes += chunk.length;
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        timedOut,
        stdout: '',
        stderr: err.message
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = truncateOutput(Buffer.concat(stdoutChunks).toString('utf8'), maxOutputBytes);
      const stderr = truncateOutput(Buffer.concat(stderrChunks).toString('utf8'), maxOutputBytes);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        timedOut,
        stdout,
        stderr
      });
    });
  });
}
