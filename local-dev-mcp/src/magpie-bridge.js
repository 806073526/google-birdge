import fs from 'node:fs';
import path from 'node:path';
import { isInsideRoot, truncateOutput, validatePath } from './guardrails.js';
import { createCheckpoint } from './checkpoints.js';

function parseMcpResponseText(raw, contentType = '') {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload) dataLines.push(payload);
      }
    }
    if (dataLines.length === 0) return null;
    // Last JSON-RPC response in stream
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // continue
      }
    }
    throw new Error(`Unable to parse SSE JSON payload from Magpie Hub.`);
  }
  return JSON.parse(trimmed);
}

function stripQuotedLiterals(sql) {
  // Replace single-quoted, double-quoted, and backtick-quoted strings with spaces (respecting backslash & doubled-quote escapes)
  return sql.replace(/'(?:\\.|''|[^'\\])*'|"(?:\\.|""|[^"\\])*"|`(?:``|[^`])*`/g, ' ');
}

function validateReadOnlySql(sql) {
  if (!sql || typeof sql !== 'string' || !sql.trim()) {
    throw new Error('SQL must be a non-empty string.');
  }
  // Reject MySQL conditional executable comments (/*!50000 ... */) which bypass comment stripping
  if (/\/\*!/.test(sql)) {
    throw new Error('SQL blocked by read-only guardrail (MySQL conditional comments /*! ... */ are not permitted).');
  }

  // Strip regular comments and quoted string literals before checking statement count / keywords
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/#[^\r\n]*/g, ' ');

  const withoutStrings = stripQuotedLiterals(withoutComments).trim();
  if (!withoutStrings) {
    throw new Error('SQL contains no executable statements.');
  }

  // Allow at most one optional trailing semicolon; forbid stacked multi-statements
  const withoutTrailingSemi = withoutStrings.replace(/;\s*$/, '');
  if (withoutTrailingSemi.includes(';')) {
    throw new Error('SQL blocked by read-only guardrail (multi-statement queries with ";" are disabled in read-only mode).');
  }

  const READ_ONLY_START = /^(select|show|describe|desc|explain|with)\b/i;
  const WRITE_OR_LOCK_KEYWORDS = /\b(insert|update|delete|drop|alter|truncate|create|replace|rename|grant|revoke|call|exec|execute|set|lock|unlock|load|into\s+outfile|into\s+dumpfile|handler|do|flush|reset|purge|kill|shutdown|install|uninstall|prepare|deallocate|for\s+update|lock\s+in\s+share\s+mode|load_file)\b/i;

  if (!READ_ONLY_START.test(withoutTrailingSemi)) {
    throw new Error(
      `SQL blocked by read-only guardrail (only single SELECT/SHOW/DESCRIBE/EXPLAIN/WITH queries are allowed; set magpieDbAllowWrite=true in config.json to enable writes).`
    );
  }
  if (WRITE_OR_LOCK_KEYWORDS.test(withoutTrailingSemi)) {
    throw new Error('SQL blocked by read-only guardrail (mutating or locking keyword detected).');
  }
}

export class MagpieHubClient {
  constructor(config) {
    this.config = config;
    this.sessionId = null;
    this.initPromise = null;
    this.nextId = 1;
  }

  async _ensureSession() {
    if (this.sessionId) return this.sessionId;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch(this.config.magpieHubUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: this.nextId++,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'local-dev-mcp-bridge', version: '1.0.0' }
            }
          }),
          signal: controller.signal
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Magpie Hub initialize failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
        }

        const sid = res.headers.get('mcp-session-id');
        await res.text();

        await fetch(this.config.magpieHubUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(sid ? { 'Mcp-Session-Id': sid } : {})
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized'
          })
        }).catch(() => {});

        // Set sessionId only after notifications/initialized finishes so concurrent callers don't race ahead of handshake
        this.sessionId = sid || '__stateless__';
        return this.sessionId;
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new Error(`Timed out connecting to Magpie Hub at ${this.config.magpieHubUrl}`);
        }
        throw new Error(`Magpie Hub unreachable at ${this.config.magpieHubUrl}: ${err?.message || err}`);
      } finally {
        clearTimeout(timer);
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async _rpc(method, params = {}, timeoutMs = 50000) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sid = await this._ensureSession();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(this.config.magpieHubUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(sid && sid !== '__stateless__' ? { 'Mcp-Session-Id': sid } : {})
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: this.nextId++,
            method,
            params
          }),
          signal: controller.signal
        });

        if (res.status === 404 && attempt === 0) {
          if (this.sessionId === sid) this.sessionId = null;
          continue;
        }

        const raw = await res.text();
        if (!res.ok) {
          throw new Error(`Magpie Hub HTTP ${res.status}: ${raw.slice(0, 300)}`);
        }

        const parsed = parseMcpResponseText(raw, res.headers.get('content-type') || '');
        if (!parsed) {
          throw new Error('Empty response from Magpie Hub');
        }
        if (parsed.error) {
          if (attempt === 0 && /session/i.test(parsed.error.message || '')) {
            if (this.sessionId === sid) this.sessionId = null;
            continue;
          }
          throw new Error(`Magpie Hub RPC error (${parsed.error.code}): ${parsed.error.message}`);
        }
        return parsed.result;
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new Error(`Magpie Hub call "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        if (attempt === 0 && /fetch failed|ECONNRESET|ECONNREFUSED/i.test(err?.message || '')) {
          if (this.sessionId === sid) this.sessionId = null;
          if (/ECONNREFUSED/i.test(err?.message || '')) {
            throw new Error(`Magpie Hub is not running at ${this.config.magpieHubUrl}`);
          }
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  isToolAllowed(toolName) {
    const prefixes = this.config.magpieAllowedPrefixes || [];
    return prefixes.some((p) => toolName.startsWith(p));
  }

  async listAllowedTools(filter = null) {
    const result = await this._rpc('tools/list', {}, 15000);
    const allTools = Array.isArray(result?.tools) ? result.tools : [];
    const allowed = allTools.filter((t) => this.isToolAllowed(t.name));
    if (!filter) return allowed;
    const q = filter.toLowerCase();
    return allowed.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.description || '').toLowerCase().includes(q)
    );
  }

  async callAllowedTool(toolName, args = {}, allowedRoots) {
    if (!this.isToolAllowed(toolName)) {
      throw new Error(
        `Access denied: Magpie tool "${toolName}" is not permitted (allowed prefixes: ${(this.config.magpieAllowedPrefixes || []).join(', ')}).`
      );
    }

    const safeArgs = args && typeof args === 'object' ? { ...args } : {};

    // Tool-specific guardrails
    if (toolName.startsWith('codegraph__')) {
      if (!safeArgs.projectPath || typeof safeArgs.projectPath !== 'string') {
        throw new Error('codegraph tools require an absolute projectPath inside allowed workspace roots.');
      }
      const { resolved } = validatePath(safeArgs.projectPath, allowedRoots, { access: 'read' });
      safeArgs.projectPath = resolved;
    } else if (toolName.startsWith('dbhub-mysql__')) {
      if (!this.config.magpieDbAllowWrite) {
        validateReadOnlySql(safeArgs.sql);
      }
    } else if (toolName.startsWith('magpie-memory__')) {
      if (typeof safeArgs.project === 'string' && /^([A-Za-z]:[\\/]|\\\\|\/|\.\.)/.test(safeArgs.project.trim())) {
        const { resolved } = validatePath(safeArgs.project, allowedRoots, { access: 'read' });
        safeArgs.project = resolved;
      }
    } else if (toolName.startsWith('fastctx__')) {
      const secretExcludes = [
        '!**/auth-state.json',
        '!**/orca-runtime.json',
        '!**/.env',
        '!**/.env.local',
        '!**/.env.production',
        '!**/.env.development',
        '!**/.env.test',
        '!**/*.key',
        '!**/*.pem',
        '!**/*.p12',
        '!**/*.pfx',
        '!**/frpc.toml',
        '!**/local-dev-mcp/data/**',
        '!**/local-dev-mcp/logs/**',
        '!**/local-dev-mcp/src/config.js'
      ];
      if (toolName === 'fastctx__glob') {
        if (!safeArgs.path || typeof safeArgs.path !== 'string') {
          throw new Error('fastctx__glob requires an explicit path inside allowed workspace roots.');
        }
        const { resolved } = validatePath(safeArgs.path, allowedRoots, { access: 'read' });
        safeArgs.path = resolved;
        const pat = Array.isArray(safeArgs.pattern) ? [...safeArgs.pattern] : [];
        safeArgs.pattern = [...pat, ...secretExcludes];
      } else if (toolName === 'fastctx__grep') {
        if (!safeArgs.path || typeof safeArgs.path !== 'string') {
          throw new Error('fastctx__grep requires an explicit path inside allowed workspace roots.');
        }
        const { resolved } = validatePath(safeArgs.path, allowedRoots, { access: 'read' });
        safeArgs.path = resolved;
        const globs = Array.isArray(safeArgs.glob) ? [...safeArgs.glob] : [];
        safeArgs.glob = [...globs, ...secretExcludes];
      } else if (toolName === 'fastctx__inspect_local_file') {
        if (typeof safeArgs.file_path === 'string' && safeArgs.file_path.trim()) {
          const { resolved } = validatePath(safeArgs.file_path, allowedRoots, { readOnly: true });
          safeArgs.file_path = resolved;
        } else if (Array.isArray(safeArgs.files) && safeArgs.files.length > 0) {
          safeArgs.files = safeArgs.files.map((entry) => {
            if (!entry || typeof entry.path !== 'string') {
              throw new Error('Each item in fastctx__inspect_local_file.files requires a valid path.');
            }
            const { resolved } = validatePath(entry.path, allowedRoots, { readOnly: true });
            return { ...entry, path: resolved };
          });
        } else {
          throw new Error('fastctx__inspect_local_file requires file_path or files inside allowed workspace roots.');
        }
      } else if (toolName === 'fastctx__replace') {
        if (!safeArgs.path || typeof safeArgs.path !== 'string') {
          throw new Error('fastctx__replace requires an explicit path inside allowed workspace roots.');
        }
        const { resolved } = validatePath(safeArgs.path, allowedRoots);
        safeArgs.path = resolved;
        if (!safeArgs.dry_run && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          createCheckpoint(resolved, 'fastctx__replace');
        }
        const globs = Array.isArray(safeArgs.glob) ? [...safeArgs.glob] : [];
        safeArgs.glob = [...globs, ...secretExcludes];
      }
    } else if (toolName.startsWith('hz-autojs-')) {
      const localPathFields = [
        'outputPath',
        'scriptPath',
        'sourcePath',
        'targetDirectory',
        'localRoot',
        'stateDir',
        'localPath',
        'appIcon',
        'splashIcon'
      ];
      for (const field of localPathFields) {
        if (typeof safeArgs[field] === 'string' && safeArgs[field].trim()) {
          const { resolved } = validatePath(safeArgs[field], allowedRoots);
          safeArgs[field] = resolved;
        }
      }
    } else if (toolName.startsWith('run_code__')) {
      throw new Error(
        'Access denied: run_code__ tools are not enabled (remote code execution is blocked even if configured in magpieAllowedPrefixes).'
      );
    }

    const result = await this._rpc('tools/call', {
      name: toolName,
      arguments: safeArgs
    }, 52000);

    const rawBlocks = Array.isArray(result?.content) ? result.content : [];
    const contentBlocks = [];
    for (const blk of rawBlocks) {
      if (blk?.type === 'text') {
        contentBlocks.push({
          type: 'text',
          text: truncateOutput(blk.text || '', this.config.maxOutputBytes)
        });
      } else if (blk?.type === 'image' && typeof blk.data === 'string' && typeof blk.mimeType === 'string') {
        contentBlocks.push({
          type: 'image',
          data: blk.data,
          mimeType: blk.mimeType
        });
      } else {
        contentBlocks.push({
          type: 'text',
          text: truncateOutput(JSON.stringify(blk), this.config.maxOutputBytes)
        });
      }
    }
    if (contentBlocks.length === 0) {
      contentBlocks.push({
        type: 'text',
        text: truncateOutput(JSON.stringify(result), this.config.maxOutputBytes)
      });
    }
    return {
      isError: Boolean(result?.isError),
      content: contentBlocks
    };
  }
}

function parseSkillFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: null, description: null };
  const fm = m[1];
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  const clean = (s) => (s ? s.trim().replace(/^["']|["']$/g, '') : null);
  return {
    name: clean(nameMatch?.[1]),
    description: clean(descMatch?.[1])
  };
}

export function listMagpieSkills(skillsBaseDir, query = null) {
  if (!skillsBaseDir || !fs.existsSync(skillsBaseDir)) {
    throw new Error(`Magpie skills directory not found: ${skillsBaseDir}`);
  }
  const subSkillsDir = path.join(skillsBaseDir, '.skills');
  const results = [];

  if (fs.existsSync(subSkillsDir)) {
    const entries = fs.readdirSync(subSkillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const candidate = path.join(subSkillsDir, ent.name);
      let realDir;
      try {
        realDir = fs.realpathSync(candidate);
        if (!fs.statSync(realDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const skillMd = path.join(realDir, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const content = fs.readFileSync(skillMd, 'utf8');
      const fm = parseSkillFrontmatter(content);
      results.push({
        name: fm.name || ent.name,
        folder: ent.name,
        description: fm.description || '(no description)'
      });
    }
  }

  if (!query) return results;
  const q = query.toLowerCase();
  return results.filter(
    (s) =>
      s.name.toLowerCase().includes(q) ||
      s.folder.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q)
  );
}

export function readMagpieSkill(skillsBaseDir, skillName, relativePath = 'SKILL.md', maxOutputBytes = 65536) {
  if (!skillName || typeof skillName !== 'string' || /[\\/]/.test(skillName) || skillName === '.' || skillName === '..') {
    throw new Error('Invalid skillName.');
  }
  if (!relativePath || typeof relativePath !== 'string' || relativePath.includes('\0')) {
    throw new Error('Invalid relativePath.');
  }

  const subSkillsDir = path.join(skillsBaseDir, '.skills');
  const candidateDir = path.join(subSkillsDir, skillName);
  if (!fs.existsSync(candidateDir)) {
    throw new Error(`Skill "${skillName}" not found in ${subSkillsDir}`);
  }

  const skillRoot = fs.realpathSync(candidateDir);
  if (!fs.statSync(skillRoot).isDirectory()) {
    throw new Error(`Skill "${skillName}" is not a directory.`);
  }

  const targetCandidate = path.resolve(skillRoot, relativePath);
  if (!fs.existsSync(targetCandidate)) {
    throw new Error(`File "${relativePath}" not found inside skill "${skillName}".`);
  }
  const realTarget = fs.realpathSync(targetCandidate);
  if (!isInsideRoot(realTarget, skillRoot)) {
    throw new Error(`Access denied: "${relativePath}" escapes skill directory "${skillName}".`);
  }
  const st = fs.statSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`Target "${relativePath}" is not a file.`);
  }
  if (st.size > 1024 * 1024) {
    throw new Error(`Skill file too large (${st.size} bytes > 1MB limit).`);
  }

  const buf = fs.readFileSync(realTarget);
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) {
      throw new Error(`Binary file cannot be read as text: ${relativePath}`);
    }
  }

  let extraFiles = [];
  if (relativePath === 'SKILL.md') {
    const queue = [skillRoot];
    while (queue.length > 0 && extraFiles.length < 40) {
      const dir = queue.shift();
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          queue.push(full);
        } else if (ent.isFile()) {
          const rel = path.relative(skillRoot, full).replace(/\\/g, '/');
          if (rel !== 'SKILL.md') extraFiles.push(rel);
        }
      }
    }
  }

  const header = `Skill: ${skillName} | File: ${relativePath}`;
  const footer = extraFiles.length > 0
    ? `\n\n--- Supporting files in "${skillName}" ---\n${extraFiles.join('\n')}`
    : '';
  return truncateOutput(`${header}\n\n${buf.toString('utf8')}${footer}`, maxOutputBytes);
}
