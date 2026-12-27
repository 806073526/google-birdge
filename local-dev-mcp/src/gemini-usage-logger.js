import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_GEMINI_WEB_USAGE_FILE = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'T3UsageTray',
  'gemini-web-mcp-usage.jsonl'
);

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;
export const DEFAULT_ACTIVE_GEMINI_CHAT_TTL_MS = 30 * 60 * 1000;

let writeChain = Promise.resolve();

function sanitizeGeminiTitle(rawTitle) {
  const title = String(rawTitle || '').trim();
  return /^google\s*gemini$/i.test(title) ? '' : title;
}

function normalizeActiveChatId(rawValue, normalizeFn = null) {
  const raw = String(rawValue || '').trim();
  if (!raw) return '';
  if (typeof normalizeFn === 'function') {
    const normalized = String(normalizeFn(raw) || '').trim();
    if (normalized) return normalized;
  }
  const urlMatch = /\/(?:u\/\d+\/)?app\/([^/?#]+)/i.exec(raw);
  if (urlMatch) {
    try {
      return decodeURIComponent(urlMatch[1]).trim();
    } catch {
      return urlMatch[1].trim();
    }
  }
  const cPrefixed = /^c_([0-9a-f]{16})$/i.exec(raw);
  if (cPrefixed) return cPrefixed[1];
  if (/^[A-Za-z0-9._-]+$/.test(raw)) return raw;
  return '';
}

export function createActiveGeminiChatStore({
  ttlMs = DEFAULT_ACTIVE_GEMINI_CHAT_TTL_MS,
  now = () => Date.now(),
  normalizeChatId = null
} = {}) {
  let active = null;
  const effectiveTtlMs = Math.max(1000, Number(ttlMs) || DEFAULT_ACTIVE_GEMINI_CHAT_TTL_MS);

  return {
    update(payload = {}) {
      const rawChat = payload.chatId || payload.sourceChatId || payload.sourceUrl || payload.url || '';
      const chatId = normalizeActiveChatId(rawChat, normalizeChatId);
      if (!chatId) return null;
      const incomingTitle = sanitizeGeminiTitle(payload.title || payload.sourceTitle || '');
      const preservedTitle = (!incomingTitle && active && active.chatId === chatId) ? active.title : '';
      const title = incomingTitle || preservedTitle || '';
      const nowMs = Number(now());
      const sourceUrl = `https://gemini.google.com/app/${encodeURIComponent(chatId)}`;
      active = {
        chatId,
        sourceUrl,
        title,
        tabId: payload.tabId ?? (active && active.chatId === chatId ? active.tabId : null),
        updatedAtMs: Number.isFinite(Number(payload.updatedAtMs)) && Number(payload.updatedAtMs) > 0
          ? Number(payload.updatedAtMs)
          : nowMs,
        receivedAtMs: nowMs
      };
      return { ...active };
    },
    get() {
      if (!active) return null;
      const nowMs = Number(now());
      if (nowMs - active.receivedAtMs > effectiveTtlMs) {
        active = null;
        return null;
      }
      return { ...active };
    },
    clear() {
      active = null;
    }
  };
}

/**
 * Rough token estimator for mixed CJK/ASCII tool payloads (~1.5 tokens per CJK
 * char, ~1 token per 4 non-CJK chars).
 */
export function estimateTokensFromText(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjkMatches = s.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, s.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 1.5 + nonCjkCount / 4));
}

function safeSerialize(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function resolveGeminiWebUsageFile(config = {}) {
  const fromEnv = String(process.env.GEMINI_WEB_USAGE_FILE || '').trim();
  if (fromEnv) return fromEnv;
  const fromCfg = String(config?.geminiWebUsageFile || '').trim();
  if (fromCfg) return fromCfg;
  return DEFAULT_GEMINI_WEB_USAGE_FILE;
}

function extractCbChatIdFallback(message) {
  const raw = String(message ?? '');
  const tagRegex = /\[cb:\s*([A-Za-z0-9._-]+)\s*\]/gi;
  let last = '';
  let match;
  while ((match = tagRegex.exec(raw)) !== null) {
    const seg = String(match[1] || '').trim();
    const cPrefixed = /^c_([0-9a-f]{16})$/i.exec(seg);
    last = cPrefixed ? cPrefixed[1] : seg;
  }
  return last;
}

function resolveSessionMeta(args, config) {
  let peeked = null;
  try {
    if (typeof config?.peekDispatchContext === 'function') {
      peeked = config.peekDispatchContext(args || {});
    }
  } catch {
    peeked = null;
  }

  let activeChat = null;
  try {
    if (typeof config?.getActiveGeminiChat === 'function') {
      activeChat = config.getActiveGeminiChat();
    }
  } catch {
    activeChat = null;
  }

  const normalize = typeof config?.normalizeSourceChatId === 'function'
    ? config.normalizeSourceChatId
    : (v) => String(v || '').trim();

  const explicitRaw =
    args?.sourceChatId
    || args?.sourceUrl
    || extractCbChatIdFallback(args?.message);

  const rawSession =
    explicitRaw
    || peeked?.sourceChatId
    || activeChat?.chatId
    || '';

  let sessionId = '';
  if (rawSession) {
    sessionId = normalizeActiveChatId(rawSession, normalize);
  }
  if (!sessionId) {
    sessionId = 'gemini-web-unscoped';
  }

  const explicitTitle = sanitizeGeminiTitle(args?.sourceTitle || args?.title || '');
  const peekedTitle = (!explicitRaw || normalizeActiveChatId(peeked?.sourceChatId, normalize) === sessionId)
    ? sanitizeGeminiTitle(peeked?.sourceTitle || '')
    : '';
  const activeTitle = (activeChat?.chatId && normalizeActiveChatId(activeChat.chatId, normalize) === sessionId)
    ? sanitizeGeminiTitle(activeChat.title || '')
    : '';
  const title = explicitTitle || peekedTitle || activeTitle || '';
  return { sessionId, title };
}

/**
 * Enqueue a non-blocking, fault-tolerant JSONL usage record for a Gemini Web
 * MCP tool invocation. Errors are swallowed silently so tool execution is
 * never affected.
 */
export function recordGeminiWebToolUsage({ toolName, args, result, config }) {
  try {
    const filePath = resolveGeminiWebUsageFile(config);
    if (!filePath) return;

    const reqText = safeSerialize(args ?? {});
    const respText = safeSerialize(result ?? {});
    const reqBytes = Buffer.byteLength(reqText, 'utf8');
    const respBytes = Buffer.byteLength(respText, 'utf8');
    const inputEst = estimateTokensFromText(reqText);
    const outputEst = estimateTokensFromText(respText);
    const { sessionId, title } = resolveSessionMeta(args, config);

    const record = {
      tsMs: Date.now(),
      sessionId,
      title,
      toolName: String(toolName || 'unknown'),
      reqBytes,
      respBytes,
      inputEst,
      outputEst
    };
    const line = JSON.stringify(record) + '\n';

    writeChain = writeChain
      .then(async () => {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.appendFile(filePath, line, 'utf8');
      })
      .catch(() => {});
  } catch {
    // Silent fault tolerance: logging must never interfere with MCP tool calls.
  }
}

export async function flushGeminiWebUsageWrites() {
  try {
    await writeChain;
  } catch {
    // ignore
  }
}
