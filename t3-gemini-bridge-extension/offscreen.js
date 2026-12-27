const SSE_HEARTBEAT_TIMEOUT_MS = 45000;
const SSE_WATCHDOG_CHECK_MS = 5000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

let abortController = null;
let currentStreamAbort = null;
let sleepAbortResolve = null;
let activeConfigKey = '';
let latestConfig = null;
let latestStatus = { state: 'disconnected', message: '未连接', at: 0 };
let lastConnectedAt = 0;
let lastStreamActivityAt = 0;
let reconnectAttempt = 0;
let patrolTicker = null;
let heartbeatWatchdog = null;

function computeBackoffDelayMs(attempt) {
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** safeAttempt));
  const jitter = (Math.random() * 0.2 - 0.1) * raw;
  return Math.max(500, Math.min(RECONNECT_MAX_MS, Math.round(raw + jitter)));
}

function setStatus(state, message, extra = {}) {
  latestStatus = { state, message, at: Date.now(), ...extra };
  if (state === 'connected') {
    lastConnectedAt = Date.now();
    lastStreamActivityAt = Date.now();
  }
  chrome.runtime.sendMessage({ target: 'background', type: 'sse-status', status: latestStatus }).catch(() => {});
}

function startPatrolTicker() {
  if (patrolTicker) return;
  patrolTicker = setInterval(() => {
    chrome.runtime.sendMessage({
      target: 'background',
      type: 'sse-heartbeat',
      at: Date.now(),
      source: 'offscreen-patrol',
      connectedAt: lastConnectedAt,
      lastStreamActivityAt
    }).catch(() => {});
  }, 10000);
}

function startHeartbeatWatchdog() {
  if (heartbeatWatchdog) return;
  heartbeatWatchdog = setInterval(() => {
    if (latestStatus.state !== 'connected' || !currentStreamAbort || lastStreamActivityAt <= 0) return;
    const silentMs = Date.now() - lastStreamActivityAt;
    if (silentMs > SSE_HEARTBEAT_TIMEOUT_MS) {
      reconnectAttempt = 0;
      setStatus('reconnecting', `心跳超时（${Math.round(silentMs / 1000)}s 无响应），正在重连…`, {
        reason: 'heartbeat-timeout'
      });
      try {
        currentStreamAbort.abort();
      } catch {}
    }
  }, SSE_WATCHDOG_CHECK_MS);
}

function wakeReconnectSleep() {
  if (typeof sleepAbortResolve === 'function') {
    const fn = sleepAbortResolve;
    sleepAbortResolve = null;
    fn();
  }
}

function interruptibleSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const finish = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (sleepAbortResolve === finish) sleepAbortResolve = null;
      signal?.removeEventListener?.('abort', finish);
      resolve();
    };
    sleepAbortResolve = finish;
    signal?.addEventListener?.('abort', finish, { once: true });
    timer = setTimeout(finish, ms);
  });
}

async function parseSseStream(response, configKey) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
    lastStreamActivityAt = Date.now();
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');
      if (activeConfigKey !== configKey) return;
      let eventName = 'message';
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) {
        if (block.trim() === ': ping') {
          chrome.runtime.sendMessage({
            target: 'background',
            type: 'sse-heartbeat',
            source: 'sse-ping',
            at: Date.now()
          }).catch(() => {});
        }
        continue;
      }
      try {
        const payload = JSON.parse(dataLines.join('\n'));
        if (eventName === 'connected') {
          chrome.runtime.sendMessage({
            target: 'background',
            type: 'sse-heartbeat',
            source: 'sse-connected',
            at: Date.now()
          }).catch(() => {});
        } else if (eventName === 't3-event') {
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-event', event: payload }).catch(() => {});
        } else if (eventName === 't3-dispatched') {
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-dispatched', payload }).catch(() => {});
        } else if (eventName === 'gemini-task-dispatch') {
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-gemini-task-dispatch', payload }).catch(() => {});
        } else if (eventName === 'debug-state-request') {
          chrome.runtime.sendMessage({ target: 'background', type: 'debug-state-request', payload }).catch(() => {});
        } else if (eventName === 'extension-reload') {
          chrome.runtime.sendMessage({
            target: 'background',
            type: 'extension-reload',
            payload
          }).catch(() => {
            try {
              chrome.runtime.reload();
            } catch {}
          });
          return;
        }
      } catch {
        // Ignore malformed event blocks and keep reading.
      }
    }
  }
}

async function connect(config, { force = false } = {}) {
  latestConfig = config;
  const nextKey = `${config.serverUrl}|${config.localEventToken}`;
  if (!force && activeConfigKey === nextKey && abortController && !abortController.signal.aborted) {
    chrome.runtime.sendMessage({ target: 'background', type: 'sse-status', status: latestStatus }).catch(() => {});
    return;
  }
  if (abortController) abortController.abort();
  if (currentStreamAbort) {
    try { currentStreamAbort.abort(); } catch {}
    currentStreamAbort = null;
  }
  wakeReconnectSleep();
  abortController = new AbortController();
  const controller = abortController;
  const configKey = nextKey;
  activeConfigKey = configKey;
  reconnectAttempt = 0;
  startPatrolTicker();
  startHeartbeatWatchdog();

  const base = String(config.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
  const token = String(config.localEventToken || '');
  if (!token) {
    setStatus('disconnected', '请先填写 localEventToken');
    return;
  }

  while (!controller.signal.aborted && activeConfigKey === configKey) {
    const streamController = new AbortController();
    currentStreamAbort = streamController;
    const onParentAbort = () => streamController.abort();
    controller.signal.addEventListener('abort', onParentAbort, { once: true });
    let connectedThisAttempt = false;
    try {
      setStatus('connecting', reconnectAttempt > 0 ? `正在重连本机 SSE（第 ${reconnectAttempt} 次）…` : '正在连接本机 SSE 服务…');
      const response = await fetch(`${base}/local/t3-events?token=${encodeURIComponent(token)}`, {
        method: 'GET',
        headers: { 'X-Local-Token': token },
        cache: 'no-store',
        signal: streamController.signal
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      connectedThisAttempt = true;
      reconnectAttempt = 0;
      setStatus('connected', '已连接本机 SSE 实时推送');
      await parseSseStream(response, configKey);
      if (!controller.signal.aborted && activeConfigKey === configKey) {
        const delayMs = computeBackoffDelayMs(reconnectAttempt);
        reconnectAttempt += 1;
        setStatus('reconnecting', `SSE 连接已断开，${(delayMs / 1000).toFixed(1)}s 后重连…`, {
          attempt: reconnectAttempt,
          nextRetryMs: delayMs
        });
        await interruptibleSleep(delayMs, controller.signal);
      }
    } catch (err) {
      if (controller.signal.aborted || activeConfigKey !== configKey) return;
      const delayMs = computeBackoffDelayMs(reconnectAttempt);
      reconnectAttempt += 1;
      const reason = streamController.signal.aborted && connectedThisAttempt
        ? '心跳超时或主动重置'
        : (err?.message || '网络错误');
      setStatus('reconnecting', `连接中断：${reason}，${(delayMs / 1000).toFixed(1)}s 后重试`, {
        attempt: reconnectAttempt,
        nextRetryMs: delayMs
      });
      await interruptibleSleep(delayMs, controller.signal);
    } finally {
      controller.signal.removeEventListener('abort', onParentAbort);
      if (currentStreamAbort === streamController) currentStreamAbort = null;
    }
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    reconnectAttempt = 0;
    wakeReconnectSleep();
    if (latestStatus.state !== 'connected' && latestConfig) {
      connect(latestConfig, { force: true }).catch(() => {});
    }
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  if (message.type === 'config') {
    connect(message.config).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'reconnect') {
    reconnectAttempt = 0;
    wakeReconnectSleep();
    if (latestConfig) {
      connect(latestConfig, { force: true }).catch(() => {});
    } else if (currentStreamAbort) {
      try { currentStreamAbort.abort(); } catch {}
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'get-status') {
    sendResponse({ ok: true, status: latestStatus, lastStreamActivityAt });
    return false;
  }
  return false;
});
