import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { isInsideRoot } from './guardrails.js';

export const ALLOWED_RESTART_APPS = Object.freeze([
  't3-usage-tray',
  'local-dev-mcp',
  't3-gemini-bridge-extension',
  'reload-extension'
]);

const DEFAULT_T3_USAGE_TRAY_DIR = 'E:\\selfWork\\t3-usage-tray';
const DEFAULT_LOCAL_DEV_MCP_TASK_NAME = '\\SelfWork local-dev-mcp';
const SAFE_TASK_NAME_RE = /^\\?[A-Za-z0-9 _.-]+$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15000, ...options }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || err?.message || '').trim()
      });
    });
  });
}

function defaultSpawnDetached(file, args, options = {}) {
  const child = spawn(file, args, {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    ...options
  });
  child.unref();
  return { pid: child.pid ?? null };
}

function resolveRealInsideDir(targetPath, expectedDir) {
  const realDir = fs.realpathSync.native(expectedDir);
  const realTarget = fs.realpathSync.native(targetPath);
  if (!isInsideRoot(realTarget, realDir)) {
    throw new Error(`Access denied: target binary "${targetPath}" escapes whitelisted directory.`);
  }
  return realTarget;
}

async function replaceBinaryWithRetry(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      try {
        fs.renameSync(srcPath, destPath);
        return;
      } catch (renameErr) {
        if (renameErr?.code !== 'EPERM' && renameErr?.code !== 'EEXIST' && renameErr?.code !== 'EXDEV') {
          throw renameErr;
        }
        fs.copyFileSync(srcPath, destPath);
        fs.unlinkSync(srcPath);
        return;
      }
    } catch (err) {
      lastErr = err;
      await sleep(300 * (attempt + 1));
    }
  }
  throw new Error(`Failed to replace "${destPath}" from "${srcPath}": ${lastErr?.message || String(lastErr)}`);
}

async function restartT3UsageTray({ replaceFromNew = false }, config = {}) {
  const trayDir = path.resolve(String(config.t3UsageTrayDir || DEFAULT_T3_USAGE_TRAY_DIR));
  const distDir = path.join(trayDir, 'dist');
  const exePath = path.join(distDir, 't3-usage-tray.exe');
  const newExePath = path.join(distDir, 't3-usage-tray-new.exe');

  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    throw new Error(`Whitelisted t3-usage-tray dist directory not found: ${distDir}`);
  }

  if (replaceFromNew) {
    if (!fs.existsSync(newExePath) || !fs.statSync(newExePath).isFile()) {
      throw new Error(`Replacement binary not found: ${newExePath}`);
    }
    resolveRealInsideDir(newExePath, distDir);
  } else if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) {
    throw new Error(`Target binary not found: ${exePath}`);
  }

  const runExec = typeof config.restartExecFile === 'function' ? config.restartExecFile : defaultExecFile;
  const runSpawn = typeof config.restartSpawnDetached === 'function' ? config.restartSpawnDetached : defaultSpawnDetached;

  // Stop existing tray instance (exit code 128 means process was not running).
  const killRes = await runExec('taskkill.exe', ['/IM', 't3-usage-tray.exe', '/F']);
  const wasRunning = killRes.code === 0;
  if (wasRunning && typeof config.restartExecFile !== 'function') {
    await sleep(500);
  }

  let replaced = false;
  if (replaceFromNew) {
    const realNew = resolveRealInsideDir(newExePath, distDir);
    await replaceBinaryWithRetry(realNew, exePath);
    replaced = true;
  }

  const realExe = resolveRealInsideDir(exePath, distDir);
  const launched = runSpawn(realExe, [], { cwd: trayDir });

  return {
    ok: true,
    app: 't3-usage-tray',
    stoppedExisting: wasRunning,
    replacedFromNew: replaced,
    exePath: realExe,
    pid: launched?.pid ?? null
  };
}

async function restartLocalDevMcp({ replaceFromNew = false }, config = {}) {
  if (replaceFromNew) {
    throw new Error('replaceFromNew is only supported for app="t3-usage-tray".');
  }
  const taskName = String(config.localDevMcpTaskName || DEFAULT_LOCAL_DEV_MCP_TASK_NAME).trim();
  if (!SAFE_TASK_NAME_RE.test(taskName)) {
    throw new Error('Configured scheduled task name failed whitelist validation.');
  }

  const currentPid = Number.isInteger(config.currentPid) ? config.currentPid : process.pid;
  const runSpawn = typeof config.restartSpawnDetached === 'function' ? config.restartSpawnDetached : defaultSpawnDetached;

  // Schedule a detached self-restart via PowerShell with zero caller-controlled interpolation:
  // wait 1.2s so this MCP response returns cleanly, stop current PID, then start the whitelisted Scheduled Task.
  const psScript = [
    'param([int]$OldPid, [string]$TaskName)',
    'Start-Sleep -Milliseconds 1200',
    'try { Stop-Process -Id $OldPid -Force -ErrorAction SilentlyContinue } catch {}',
    'Start-Sleep -Milliseconds 500',
    '& schtasks.exe /Run /TN $TaskName | Out-Null'
  ].join('; ');

  const helperArgs = [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-Command', `& { ${psScript} } -OldPid ${currentPid} -TaskName '${taskName.replace(/'/g, "''")}'`
  ];
  const helper = runSpawn('powershell.exe', helperArgs, { cwd: process.cwd() });

  return {
    ok: true,
    app: 'local-dev-mcp',
    scheduled: true,
    taskName,
    previousPid: currentPid,
    helperPid: helper?.pid ?? null
  };
}

async function reloadChromeExtension({ replaceFromNew = false, requestedApp = 't3-gemini-bridge-extension' }, config = {}) {
  if (replaceFromNew) {
    throw new Error('replaceFromNew is only supported for app="t3-usage-tray".');
  }
  if (typeof config.reloadExtension !== 'function') {
    throw new Error('Extension reload handler is not attached.');
  }

  const reloadResult = await config.reloadExtension({
    reason: 'restart_local_app',
    requestedApp
  });
  const sseClients = Number.isFinite(Number(reloadResult?.sseClients))
    ? Number(reloadResult.sseClients)
    : (Number.isFinite(Number(reloadResult?.clients)) ? Number(reloadResult.clients) : 0);

  return {
    ok: true,
    app: 't3-gemini-bridge-extension',
    ...(requestedApp !== 't3-gemini-bridge-extension' ? { requestedApp } : {}),
    action: 'extension-reload',
    event: String(reloadResult?.event || 'extension-reload'),
    requestedAt: String(reloadResult?.requestedAt || new Date().toISOString()),
    sseClients,
    delivered: sseClients > 0
  };
}

export async function restartLocalApp(args = {}, config = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Access denied: invalid restart_local_app arguments.');
  }
  const forbiddenKeys = Object.keys(args).filter((k) => k !== 'app' && k !== 'replaceFromNew');
  if (forbiddenKeys.length > 0) {
    throw new Error(`Access denied: unexpected parameter(s) not permitted by whitelist: ${forbiddenKeys.join(', ')}.`);
  }

  const app = String(args.app || '').trim();
  if (!ALLOWED_RESTART_APPS.includes(app)) {
    throw new Error(
      `Access denied: "${app || '(empty)'}" is not in the restart_local_app whitelist (${ALLOWED_RESTART_APPS.join(', ')}).`
    );
  }

  const replaceFromNew = args.replaceFromNew === true;
  if (app === 't3-usage-tray') {
    return restartT3UsageTray({ replaceFromNew }, config);
  }
  if (app === 'local-dev-mcp') {
    return restartLocalDevMcp({ replaceFromNew }, config);
  }
  if (app === 't3-gemini-bridge-extension' || app === 'reload-extension') {
    return reloadChromeExtension({ replaceFromNew, requestedApp: app }, config);
  }
  throw new Error(`Access denied: unsupported app "${app}".`);
}
