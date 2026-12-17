import fs from 'node:fs';
import path from 'node:path';
import { LOGS_DIR } from './config.js';

function getDateStamp() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function auditLog(event) {
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    const entry = {
      ts: new Date().toISOString(),
      ...event
    };
    const line = JSON.stringify(entry) + '\n';
    const auditFile = path.join(LOGS_DIR, `audit-${getDateStamp()}.jsonl`);
    fs.appendFileSync(auditFile, line, 'utf8');
  } catch (err) {
    console.error('[audit] failed to write audit log:', err?.message || err);
  }
}

export function serverLog(level, message, meta) {
  const ts = new Date().toISOString();
  const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
  const line = `[${ts}] [${level.toUpperCase()}] ${message}${suffix}`;
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    fs.appendFileSync(path.join(LOGS_DIR, 'server.log'), line + '\n', 'utf8');
  } catch {
    // ignore log write failure
  }
}
