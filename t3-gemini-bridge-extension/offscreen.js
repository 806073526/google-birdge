let abortController = null;
let activeConfigKey = '';
let latestStatus = { state: 'disconnected', message: '未连接' };
let lastConnectedAt = 0;
let patrolTicker = null;

function setStatus(state, message) {
  latestStatus = { state, message, at: Date.now() };
  if (state === 'connected') lastConnectedAt = Date.now();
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
      connectedAt: lastConnectedAt
    }).catch(() => {});
  }, 10000);
}

async function parseSseStream(response, configKey) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return;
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
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-heartbeat', at: Date.now() }).catch(() => {});
        }
        continue;
      }
      try {
        const payload = JSON.parse(dataLines.join('\n'));
        if (eventName === 't3-event') {
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-event', event: payload }).catch(() => {});
        } else if (eventName === 't3-dispatched') {
          chrome.runtime.sendMessage({ target: 'background', type: 'sse-dispatched', payload }).catch(() => {});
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

async function connect(config) {
  const nextKey = `${config.serverUrl}|${config.localEventToken}`;
  if (activeConfigKey === nextKey && abortController && !abortController.signal.aborted) {
    chrome.runtime.sendMessage({ target: 'background', type: 'sse-status', status: latestStatus }).catch(() => {});
    return;
  }
  if (abortController) abortController.abort();
  abortController = new AbortController();
  const controller = abortController;
  const configKey = `${config.serverUrl}|${config.localEventToken}`;
  activeConfigKey = configKey;
  startPatrolTicker();
  const base = String(config.serverUrl || 'http://127.0.0.1:18080').replace(/\/+$/, '');
  const token = String(config.localEventToken || '');
  if (!token) {
    setStatus('disconnected', '请先填写 localEventToken');
    return;
  }

  while (!controller.signal.aborted && activeConfigKey === configKey) {
    try {
      setStatus('connecting', '正在连接本机 SSE 服务…');
      const response = await fetch(`${base}/local/t3-events?token=${encodeURIComponent(token)}`, {
        method: 'GET',
        headers: { 'X-Local-Token': token },
        cache: 'no-store',
        signal: controller.signal
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      setStatus('connected', '已连接本机 SSE 实时推送');
      await parseSseStream(response, configKey);
      if (!controller.signal.aborted && activeConfigKey === configKey) {
        setStatus('reconnecting', 'SSE 连接已断开，正在重连…');
      }
    } catch (err) {
      if (controller.signal.aborted || activeConfigKey !== configKey) return;
      setStatus('reconnecting', `连接失败：${err?.message || '网络错误'}，3 秒后重试`);
    }
    if (controller.signal.aborted || activeConfigKey !== configKey) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;
  if (message.type === 'config') {
    connect(message.config).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'get-status') {
    sendResponse({ ok: true, status: latestStatus });
    return false;
  }
  return false;
});
