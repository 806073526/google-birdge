/**
 * ============================================================================
 * local-dev-mcp 配置文件模板 (config.example.js)
 * ============================================================================
 *
 * 使用说明：
 * 1. 本仓库已通过 .gitignore 忽略实际的 `src/config.js` 和 `data/config.json`，
 *    不会提交或覆盖任何人的本地配置。
 * 2. 首次拉取代码后，请将本文件复制为同目录下的 `src/config.js`：
 *      Copy-Item .\src\config.example.js .\src\config.js
 * 3. 根据本机环境修改 `src/config.js` 中的默认路径、公网域名、工具白名单等
 *    （也可以直接让 AI 结合你的本机路径帮你修改 `src/config.js`）。
 * 4. 服务启动时会自动读取或生成 `data/config.json`（也可先由
 *    `data/config.example.json` 复制并填写），`data/config.json` 中的字段会
 *    覆盖本文件内的 `defaults`；环境变量（如 `MCP_HOST`、`MCP_PORT`、
 *    `MCP_PUBLIC_URL`、`MCP_ALLOWED_ROOTS` 等）优先级最高。
 * 5. 后续如需共享通用配置结构或新增配置项说明，请只修改本模板文件
 *    `src/config.example.js`，不要直接提交私有的 `src/config.js`。
 * ============================================================================
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BASE_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(BASE_DIR, 'data');
export const LOGS_DIR = path.join(BASE_DIR, 'logs');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const OAUTH_STORE_FILE = path.join(DATA_DIR, 'oauth-store.json');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generatePassword(length = 20) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function loadConfig(configOverrides = null) {
  ensureDir(DATA_DIR);
  ensureDir(LOGS_DIR);

  let saved = {};
  if (fs.existsSync(CONFIG_FILE)) {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  }
  if (configOverrides && typeof configOverrides === 'object') {
    saved = { ...saved, ...configOverrides };
  }

  let dirty = false;

  // 若未配置管理员密码/静态 Client/本地事件 Token，首次启动会自动随机生成并写入 data/config.json
  if (!saved.adminPassword) {
    saved.adminPassword = generatePassword(20);
    dirty = true;
  }
  if (!saved.staticClientId) {
    saved.staticClientId = `mcp-static-${crypto.randomBytes(8).toString('hex')}`;
    dirty = true;
  }
  if (!saved.staticClientSecret) {
    saved.staticClientSecret = crypto.randomBytes(32).toString('hex');
    dirty = true;
  }

  // OAuth 静态客户端允许的回调地址；请把其中的 https://mcp.example.com 改为你自己的公网域名
  if (!Array.isArray(saved.staticRedirectUris) || saved.staticRedirectUris.length === 0) {
    saved.staticRedirectUris = [
      'https://gemini.google.com/connector/oauth/callback',
      'https://gemini.google.com/oauth/callback',
      'https://gemini.google.com/callback',
      'https://business.gemini.google/oauth/callback',
      'https://oauth.pstmn.io/v1/callback',
      'https://mcp.example.com/oauth/callback',
      'http://127.0.0.1:8080/callback',
      'http://localhost:8080/callback'
    ];
    dirty = true;
  }

  // 允许远程工具读取/搜索/修改的本地代码根目录白名单（请改成你自己的工作目录）
  if (!Array.isArray(saved.allowedRoots) || saved.allowedRoots.length === 0) {
    saved.allowedRoots = ['D:\\work\\your-project'];
    dirty = true;
  }

  if (!saved.localEventToken || typeof saved.localEventToken !== 'string' || !saved.localEventToken.trim()) {
    saved.localEventToken = crypto.randomBytes(24).toString('hex');
    dirty = true;
  }

  const homeDir = os.homedir();

  // 以下默认值仅在 data/config.json 缺少对应字段时补全；可按本机环境调整
  const defaults = {
    // 监听地址与端口（建议仅监听本机回环地址，由 frpc/Nginx 代理暴露）
    host: '127.0.0.1',
    port: 18080,
    // 对外公网访问地址（无末尾斜杠），供 OAuth 元数据与回调地址使用
    publicUrl: 'https://mcp.example.com',
    mcpPath: '/mcp',

    // 命令执行输出上限与超时控制（毫秒）
    maxOutputBytes: 65536,
    commandTimeoutMs: 20000,
    maxCommandTimeoutMs: 60000,

    // OAuth Token 有效期（秒）：Access Token 1 天，Refresh Token 30 天
    accessTokenTtlSeconds: 86400,
    refreshTokenTtlSeconds: 2592000,

    // 本机 Magpie MCP Hub 代理地址及放行的工具前缀（run_code 会在 magpie-bridge.js 中强制拦截）
    magpieHubUrl: 'http://127.0.0.1:3425/mcp/magpie/hub',
    magpieAllowedPrefixes: [
      'codegraph__',
      'fastctx__',
      'magpie-memory__',
      'magpie-sessions__',
      'dbhub-mysql__',
      'magpie-image__',
      'hz-autojs-device-mcp__',
      'hz-autojs-project-mcp__',
      'EvolTaskTools__'
    ],
    magpieDbAllowWrite: false,
    magpieSkillsDir: path.join(homeDir, '.codex', 'skills', 'magpie-skills'),

    // 本地 T3 Code 桌面端可执行文件、服务入口及数据目录路径（按实际安装位置修改）
    t3ExePath: path.join(homeDir, 'AppData', 'Local', 'Programs', 't3code', 'T3 Code (Nightly).exe'),
    t3EntryScript: path.join(homeDir, 'AppData', 'Local', 'Programs', 't3code', 'resources', 'server.asar', 'apps', 'server', 'dist', 'bin.mjs'),
    t3Home: path.join(homeDir, '.t3'),
    t3ServerOrigin: 'http://127.0.0.1:3773',

    // 本地 Orca 桌面端 CLI 与 Runtime RPC 配置（按实际安装位置修改）
    orcaExePath: path.join(homeDir, 'AppData', 'Local', 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
    orcaRuntimeFile: path.join(homeDir, 'AppData', 'Roaming', 'Orca', 'orca-runtime.json'),
    orcaNotifyEnabled: true,
    orcaPollIntervalMs: 5000,
    orcaWaitTimeoutSeconds: 60,
    orcaMaxWaitMs: 1800000,
    orcaFollowUpWindowMs: 900000,
    orcaFollowUpPollMs: 15000,

    // 本地客户端反向派单至 Gemini 网页端（Reverse Dispatch）配置
    geminiTaskMaxConcurrent: 1,
    geminiTaskTimeoutMs: 1200000,
    geminiTaskWatchdogIntervalMs: 15000,
    geminiTaskMentionName: 'Local Windows Dev Mcp',

    // T3 任务完成/等待/失败邮件通知配置（建议在 data/config.json 中填写账号与授权码）
    t3NotifyTo: null,
    t3EmailNotifyEnabled: false,
    t3PollIntervalMs: 60000,
    smtp: {
      host: 'smtp.qq.com',
      port: 465,
      secure: true,
      fallbackPort: 587,
      fallbackSecure: false,
      user: '',
      password: '',
      fromName: 'local-dev-mcp',
      from: ''
    }
  };

  for (const [key, val] of Object.entries(defaults)) {
    if (saved[key] === undefined) {
      saved[key] = val;
      dirty = true;
    }
  }

  if (dirty) {
    const tmpFile = `${CONFIG_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(saved, null, 2), 'utf8');
    fs.renameSync(tmpFile, CONFIG_FILE);
  }

  // 允许通过环境变量临时覆盖配置而不写回 data/config.json（完整支持变量列表）：
  // MCP_HOST, MCP_PORT, MCP_PUBLIC_URL, MCP_ADMIN_PASSWORD,
  // MCP_STATIC_CLIENT_ID, MCP_STATIC_CLIENT_SECRET, MCP_LOCAL_EVENT_TOKEN,
  // MCP_ALLOWED_ROOTS（逗号分隔）, T3CODE_SERVER_ORIGIN
  const allowedRoots = process.env.MCP_ALLOWED_ROOTS
    ? process.env.MCP_ALLOWED_ROOTS.split(',').map((s) => s.trim()).filter(Boolean)
    : saved.allowedRoots;

  return {
    ...saved,
    host: process.env.MCP_HOST || saved.host,
    port: process.env.MCP_PORT ? Number(process.env.MCP_PORT) : saved.port,
    publicUrl: (process.env.MCP_PUBLIC_URL || saved.publicUrl).replace(/\/+$/, ''),
    adminPassword: process.env.MCP_ADMIN_PASSWORD || saved.adminPassword,
    staticClientId: process.env.MCP_STATIC_CLIENT_ID || saved.staticClientId,
    staticClientSecret: process.env.MCP_STATIC_CLIENT_SECRET || saved.staticClientSecret,
    localEventToken: process.env.MCP_LOCAL_EVENT_TOKEN || saved.localEventToken,
    t3ServerOrigin: process.env.T3CODE_SERVER_ORIGIN || saved.t3ServerOrigin,
    t3EmailNotifyEnabled: saved.t3EmailNotifyEnabled !== false,
    t3McpRunsFile: path.join(DATA_DIR, 't3-mcp-runs.json'),
    t3StateFile: path.join(DATA_DIR, 't3-notifications.json'),
    t3EventsFile: path.join(DATA_DIR, 't3-events.json'),
    orcaExePath: process.env.ORCA_EXE_PATH || saved.orcaExePath,
    orcaRuntimeFile: process.env.ORCA_RUNTIME_FILE || saved.orcaRuntimeFile,
    orcaNotifyEnabled: saved.orcaNotifyEnabled !== false,
    orcaDataDir: DATA_DIR,
    geminiTasksFile: path.join(DATA_DIR, 'gemini-tasks.json'),
    geminiTaskMaxConcurrent: process.env.GEMINI_TASK_MAX_CONCURRENT
      ? Number(process.env.GEMINI_TASK_MAX_CONCURRENT)
      : saved.geminiTaskMaxConcurrent,
    geminiTaskTimeoutMs: process.env.GEMINI_TASK_TIMEOUT_MS
      ? Number(process.env.GEMINI_TASK_TIMEOUT_MS)
      : saved.geminiTaskTimeoutMs,
    allowedRoots
  };
}
