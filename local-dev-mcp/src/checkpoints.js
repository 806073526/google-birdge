import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const CHECKPOINTS_DIR = path.join(DATA_DIR, 'checkpoints');
const INDEX_FILE = path.join(CHECKPOINTS_DIR, 'index.json');
const MAX_CHECKPOINTS = 100;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

function ensureDir() {
  if (!fs.existsSync(CHECKPOINTS_DIR)) {
    fs.mkdirSync(CHECKPOINTS_DIR, { recursive: true });
  }
}

function loadIndex() {
  ensureDir();
  if (!fs.existsSync(INDEX_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveIndex(items) {
  ensureDir();
  const tmp = `${INDEX_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
  fs.renameSync(tmp, INDEX_FILE);
}

function makeId() {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(2).toString('hex');
  return `cp_${ts}_${rand}`;
}

export function createCheckpoint(resolvedPath, toolName) {
  ensureDir();
  const items = loadIndex();
  const id = makeId();
  const existed = fs.existsSync(resolvedPath);

  let sizeBytes = 0;
  let backupFile = null;

  if (existed) {
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) {
      throw new Error(`Cannot snapshot non-file path: ${resolvedPath}`);
    }
    if (st.size > MAX_SNAPSHOT_BYTES) {
      throw new Error(`File too large to snapshot (${st.size} bytes > ${MAX_SNAPSHOT_BYTES} limit).`);
    }
    sizeBytes = st.size;
    backupFile = `${id}.bak`;
    fs.copyFileSync(resolvedPath, path.join(CHECKPOINTS_DIR, backupFile));
  }

  const entry = {
    id,
    createdAt: new Date().toISOString(),
    tool: toolName,
    filePath: resolvedPath,
    existed,
    sizeBytes,
    backupFile,
    rolledBackAt: null
  };

  items.unshift(entry);
  while (items.length > MAX_CHECKPOINTS) {
    const removed = items.pop();
    if (removed?.backupFile) {
      const oldBak = path.join(CHECKPOINTS_DIR, removed.backupFile);
      if (fs.existsSync(oldBak)) {
        try {
          fs.unlinkSync(oldBak);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  saveIndex(items);
  return entry;
}

export function listCheckpoints({ filePath = null, limit = 20 } = {}) {
  let items = loadIndex();
  if (filePath) {
    const norm = filePath.toLowerCase();
    items = items.filter((it) => it.filePath.toLowerCase().includes(norm));
  }
  return items.slice(0, limit);
}

export function rollbackCheckpoint(checkpointId, validatePathFn, allowedRoots) {
  const items = loadIndex();
  const entry = items.find((it) => it.id === checkpointId);
  if (!entry) {
    throw new Error(`Checkpoint not found: ${checkpointId}`);
  }

  // Re-validate path against current allowedRoots & protected rules
  const { resolved } = validatePathFn(entry.filePath, allowedRoots);

  // Save a pre-rollback snapshot so rollback itself is reversible
  const reverseCp = createCheckpoint(resolved, 'rollback');

  if (!entry.existed) {
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } else {
    if (!entry.backupFile) {
      throw new Error(`Checkpoint ${checkpointId} is missing its backup file.`);
    }
    const bakPath = path.join(CHECKPOINTS_DIR, entry.backupFile);
    if (!fs.existsSync(bakPath)) {
      throw new Error(`Backup file no longer exists on disk for checkpoint ${checkpointId}.`);
    }
    const parent = path.dirname(resolved);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }
    fs.copyFileSync(bakPath, resolved);
  }

  // Reload index because createCheckpoint updated it
  const updatedItems = loadIndex();
  const target = updatedItems.find((it) => it.id === checkpointId);
  if (target) {
    target.rolledBackAt = new Date().toISOString();
    saveIndex(updatedItems);
  }

  return {
    restoredPath: resolved,
    existedBefore: entry.existed,
    reverseCheckpointId: reverseCp.id
  };
}
