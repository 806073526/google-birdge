import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { LOGS_DIR } from './config.js';
import { validateCommand, killProcessTree, truncateOutput } from './guardrails.js';

const JOBS_LOG_DIR = path.join(LOGS_DIR, 'jobs');
const MAX_JOBS_RETAINED = 100;
const MAX_JOB_LOG_BYTES = 10 * 1024 * 1024; // 10 MB per job log
const DEFAULT_JOB_TIMEOUT_SEC = 300;
const MAX_JOB_TIMEOUT_SEC = 900;

const jobs = new Map();

function ensureJobsDir() {
  if (!fs.existsSync(JOBS_LOG_DIR)) {
    fs.mkdirSync(JOBS_LOG_DIR, { recursive: true });
  }
}

function makeJobId() {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(2).toString('hex');
  return `job_${ts}_${rand}`;
}

function pruneOldJobs() {
  if (jobs.size <= MAX_JOBS_RETAINED) return;
  for (const [id, job] of jobs.entries()) {
    if (jobs.size <= MAX_JOBS_RETAINED) break;
    if (job.status !== 'running') {
      jobs.delete(id);
    }
  }
}

export function startJob({ command, cwd, timeoutSeconds, clientId }, allowedRoots) {
  ensureJobsDir();
  const safeCwd = validateCommand(command, cwd, allowedRoots);
  const effectiveTimeoutSec = Math.min(
    Math.max(1, timeoutSeconds ?? DEFAULT_JOB_TIMEOUT_SEC),
    MAX_JOB_TIMEOUT_SEC
  );
  const timeoutMs = effectiveTimeoutSec * 1000;

  const id = makeJobId();
  const logFile = path.join(JOBS_LOG_DIR, `${id}.log`);
  const logStream = fs.createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });
  logStream.write(`[${new Date().toISOString()}] START cwd=${safeCwd} cmd=${command}\n`);

  const child = spawn('cmd.exe', ['/d', '/s', '/c', command], {
    cwd: safeCwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      CI: '1'
    }
  });

  const job = {
    id,
    command,
    cwd: safeCwd,
    clientId: clientId || 'unknown',
    pid: child.pid ?? null,
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: null,
    timeoutSeconds: effectiveTimeoutSec,
    logFile,
    writtenBytes: 0,
    logCapped: false,
    timer: null
  };

  function appendOutput(prefix, chunk) {
    if (job.logCapped) return;
    const text = chunk.toString('utf8');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (job.writtenBytes + bytes > MAX_JOB_LOG_BYTES) {
      job.logCapped = true;
      logStream.write(`\n[${new Date().toISOString()}] [LOG CAPPED AT ${MAX_JOB_LOG_BYTES} BYTES]\n`);
      return;
    }
    job.writtenBytes += bytes;
    logStream.write(prefix ? `${prefix}${text}` : text);
  }

  child.stdout.on('data', (chunk) => appendOutput('', chunk));
  child.stderr.on('data', (chunk) => appendOutput('[STDERR] ', chunk));

  job.timer = setTimeout(() => {
    if (job.status === 'running') {
      job.status = 'timed_out';
      logStream.write(`\n[${new Date().toISOString()}] [TIMED OUT AFTER ${effectiveTimeoutSec}s]\n`);
      killProcessTree(job.pid);
    }
  }, timeoutMs);
  job.timer.unref();

  child.on('error', (err) => {
    clearTimeout(job.timer);
    if (job.status === 'running') {
      job.status = 'failed';
    }
    job.exitCode = -1;
    job.finishedAt = Date.now();
    logStream.write(`\n[${new Date().toISOString()}] [SPAWN ERROR] ${err.message}\n`);
    logStream.end();
  });

  child.on('close', (code) => {
    clearTimeout(job.timer);
    job.exitCode = code ?? (job.status === 'timed_out' ? 124 : 1);
    job.finishedAt = Date.now();
    if (job.status === 'running') {
      job.status = job.exitCode === 0 ? 'finished' : 'failed';
    }
    logStream.write(`\n[${new Date().toISOString()}] EXIT code=${job.exitCode} status=${job.status}\n`);
    logStream.end();
  });

  jobs.set(id, job);
  pruneOldJobs();

  return {
    jobId: id,
    pid: job.pid,
    cwd: safeCwd,
    timeoutSeconds: effectiveTimeoutSec,
    status: job.status
  };
}

export function getJob(jobId, { tailLines = 80, maxOutputBytes = 65536 } = {}) {
  const job = jobs.get(jobId);
  if (!job) {
    throw new Error(`Job not found: ${jobId}`);
  }

  let logTail = '(no output yet)';
  if (fs.existsSync(job.logFile)) {
    const raw = fs.readFileSync(job.logFile, 'utf8');
    const lines = raw.split(/\r?\n/);
    const sliced = lines.slice(Math.max(0, lines.length - tailLines));
    logTail = truncateOutput(sliced.join('\n'), Math.floor(maxOutputBytes * 0.85));
  }

  const end = job.finishedAt ?? Date.now();
  return {
    id: job.id,
    status: job.status,
    exitCode: job.exitCode,
    pid: job.pid,
    cwd: job.cwd,
    command: job.command,
    startedAt: new Date(job.startedAt).toISOString(),
    finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    durationMs: end - job.startedAt,
    logTail
  };
}

export function listJobs({ status = null, limit = 20 } = {}) {
  let list = Array.from(jobs.values()).reverse();
  if (status) {
    list = list.filter((j) => j.status === status);
  }
  return list.slice(0, limit).map((j) => ({
    id: j.id,
    status: j.status,
    exitCode: j.exitCode,
    cwd: j.cwd,
    command: j.command,
    startedAt: new Date(j.startedAt).toISOString(),
    durationMs: (j.finishedAt ?? Date.now()) - j.startedAt
  }));
}

export function stopJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) {
    throw new Error(`Job not found: ${jobId}`);
  }
  if (job.status !== 'running') {
    return {
      jobId: job.id,
      status: job.status,
      message: `Job already ${job.status} (exitCode=${job.exitCode}).`
    };
  }
  clearTimeout(job.timer);
  job.status = 'killed';
  killProcessTree(job.pid);
  return {
    jobId: job.id,
    status: job.status,
    message: `Termination signal sent to PID ${job.pid} process tree.`
  };
}
