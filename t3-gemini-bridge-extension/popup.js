import {
  buildCallbackText,
  getAutoContinueState,
  getRecentEvents,
  getSettings,
  resetAutoContinueStreak,
  resetThreadCounts,
  saveSettings
} from './bridge-store.js';
import { describePatrolStatus } from './route-queue.js';

const els = {
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  message: document.getElementById('message'),
  serverUrl: document.getElementById('serverUrl'),
  localEventToken: document.getElementById('localEventToken'),
  btnToggleToken: document.getElementById('btnToggleToken'),
  btnTest: document.getElementById('btnTest'),
  boundInfo: document.getElementById('boundInfo'),
  btnBind: document.getElementById('btnBind'),
  btnUnbind: document.getElementById('btnUnbind'),
  modeRadios: Array.from(document.querySelectorAll('input[name="mode"]')),
  modeHint: document.getElementById('modeHint'),
  fullAutoWarning: document.getElementById('fullAutoWarning'),
  maxAutoPerThread: document.getElementById('maxAutoPerThread'),
  btnResetCounts: document.getElementById('btnResetCounts'),
  counts: document.getElementById('counts'),
  events: document.getElementById('events'),
  deliveryInfo: document.getElementById('deliveryInfo'),
  queueInfo: document.getElementById('queueInfo'),
  autoContinueEnabled: document.getElementById('autoContinueEnabled'),
  autoApproveEnabled: document.getElementById('autoApproveEnabled'),
  autoContinueMaxStreak: document.getElementById('autoContinueMaxStreak'),
  btnResetAutoContinue: document.getElementById('btnResetAutoContinue'),
  autoContinueStreak: document.getElementById('autoContinueStreak'),
  autoContinueMaxDisplay: document.getElementById('autoContinueMaxDisplay'),
  autoContinueDiag: document.getElementById('autoContinueDiag'),
  autoContinueLast: document.getElementById('autoContinueLast'),
  autoMentionEnabled: document.getElementById('autoMentionEnabled'),
  autoMentionToolName: document.getElementById('autoMentionToolName'),
  autoAppendChatAnchor: document.getElementById('autoAppendChatAnchor'),
  blockOnEditing: document.getElementById('blockOnEditing'),
  blockOnGenerating: document.getElementById('blockOnGenerating'),
  blockOnRecentActivity: document.getElementById('blockOnRecentActivity'),
  bridgePanelVisible: document.getElementById('bridgePanelVisible'),
  btnResetPanelPosition: document.getElementById('btnResetPanelPosition'),
  pendingCallbacks: document.getElementById('pendingCallbacks'),
  patrolStatus: document.getElementById('patrolStatus'),
  guardTimingInfo: document.getElementById('guardTimingInfo')
};

let settings = null;
let eventsRendered = false;
let pendingCallbacksState = [];
let patrolStatusState = null;

function setMessage(text, isError = false) {
  els.message.textContent = text || '';
  els.message.className = isError ? 'msg error' : 'msg';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function describeAutoContinueLast(last) {
  if (!last || !last.at) return { summary: '暂无自动续跑检测记录', isWarning: false };
  const action = String(last.action || '');
  const reason = String(last.reason || '');
  const reasonCode = reason.split('｜')[0];
  let summary = '';
  let isWarning = false;
  if (action === 'scheduled') {
    if (reason.includes('工具脱绑')) summary = '已触发(工具脱绑重挂)';
    else if (reason.includes('@工具续发')) summary = '已触发(@工具续发)';
    else summary = '已触发(上限续跑)';
  } else if (action === 'matched') {
    if (reason.includes('工具脱绑')) summary = '命中(工具脱绑重挂)';
    else if (reason.includes('@工具续发')) summary = '命中(@工具续发)';
    else summary = '命中(上限续跑)';
  } else if (action === 'sent') {
    summary = reason.startsWith('已触发') ? reason.split('：')[0] : '已自动发送「继续」';
  } else if (action === 'filled') {
    summary = reason.startsWith('已触发') ? reason.split('：')[0] : '已填入待手动发送';
  } else if (action === 'paused-limit') {
    summary = '已达上限暂停';
    isWarning = true;
  } else if (action === 'no-match') {
    const reasonLabels = {
      'decision-question': '询问用户决策，未命中规则',
      'no-pause-pattern': '未命中规则（无暂停/续跑话术）',
      'empty': '助手消息为空，未命中规则',
      'limit-without-continue-cue': '提到上限但无继续指令',
      'service-outage-excluded': '检测到服务故障，已排除自动续跑',
      'rules-missing': '规则脚本未加载',
      '页面初始化，历史消息不触发': '页面初始化，历史消息不触发'
    };
    summary = reasonLabels[reasonCode] || '未命中规则';
    isWarning = reasonCode === 'service-outage-excluded' || reasonCode === 'rules-missing';
  } else if (action === 'no-assistant-node') {
    summary = '未找到助手消息节点';
    isWarning = true;
  } else if (action === 'queued') {
    summary = '自动续跑已排队';
  } else if (action === 'cancelled') {
    summary = `已取消自动续跑（${reason || '未知原因'}）`;
    isWarning = true;
  } else {
    summary = reason || action || '未命中规则';
  }
  return { summary, isWarning };
}

function updateStatusDisplay(status) {
  const state = status?.state || 'disconnected';
  els.statusDot.className = `dot ${state}`;
  const labels = {
    connected: '已连接，实时监听本机 T3 事件',
    connecting: '正在连接本机 SSE 服务…',
    reconnecting: `重连中：${status?.message || '连接中断，正在重试'}`,
    disconnected: `未连接：${status?.message || '请检查服务地址与 Token'}`
  };
  els.statusText.textContent = labels[state] || status?.message || state;
}

function sameGeminiPath(a, b) {
  const extract = (u) => {
    try {
      const parsed = new URL(String(u || ''));
      const m = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i.exec(parsed.pathname);
      return m ? decodeURIComponent(m[1]) : '';
    } catch {
      return '';
    }
  };
  const idA = extract(a);
  const idB = extract(b);
  return Boolean(idA && idB && idA === idB);
}

function renderBoundInfo(current) {
  if (!current.boundTabId) {
    els.boundInfo.innerHTML = '<div>尚未绑定工作标签页（不会向任何 Gemini 页推送）</div><div class="muted" style="margin-top:2px">请切到目标 Gemini 标签页后点击绑定。</div>';
    els.btnUnbind.disabled = true;
    return;
  }
  const boundUrl = current.boundTabUrl || '';
  const liveUrl = current.liveTabUrl || '';
  const urlChanged = Boolean(boundUrl && liveUrl && !sameGeminiPath(boundUrl, liveUrl));
  const routeCount = Number(current.routeCount) || 0;
  els.boundInfo.innerHTML = [
    `<div>已绑定工作标签页 tabId=${escapeHtml(String(current.boundTabId))} · 已锚定会话路由 ${routeCount} 条</div>`,
    `<div class="muted" style="margin-top:2px">绑定时会话：${escapeHtml(boundUrl || '未记录')}</div>`,
    liveUrl ? `<div class="muted" style="margin-top:2px">标签页当前 URL：${escapeHtml(liveUrl)}</div>` : '',
    urlChanged
      ? '<div style="margin-top:4px;color:#fcd34d;font-size:11px">提示：当前标签页已切至其他会话。有源会话信息的回调将在同一标签页内切回发起会话后再写入；缺少源会话的回调将被拦截，绝不回退旧会话错投。</div>'
      : '<div class="muted" style="margin-top:2px">路由策略：按 Tab 绑定投递，并强校验回调发起会话 URL（不一致时在绑定 Tab 内切回目标会话；缺少源会话一律拦截，绝不回退历史绑定 URL）。</div>'
  ].filter(Boolean).join('');
  els.btnUnbind.disabled = false;
}

function renderMode(current) {
  for (const radio of els.modeRadios) radio.checked = radio.value === current.mode;
  const isFull = current.mode === 'full';
  els.modeHint.textContent = isFull
    ? '收到事件后自动填入并点击发送；触发防循环上限时自动降级为仅预填。'
    : '收到事件后自动填入输入框并弹窗提醒，由你手动回车发送。';
  els.fullAutoWarning.hidden = !isFull;
}

function renderCounts(counts) {
  const entries = Object.entries(counts || {}).filter(([, n]) => Number(n) > 0);
  if (entries.length === 0) {
    els.counts.innerHTML = '<span class="muted">暂无已自动发送的 threadId 计数</span>';
    return;
  }
  els.counts.innerHTML = entries.map(([threadId, count]) => {
    const shortId = threadId.length > 28 ? `${threadId.slice(0, 14)}…${threadId.slice(-10)}` : threadId;
    return `<span class="count-chip" title="${escapeHtml(threadId)}">${escapeHtml(shortId)}：${Number(count)}</span>`;
  }).join('');
}

function renderEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    els.events.innerHTML = '<div class="muted">暂无事件</div>';
    return;
  }
  els.events.innerHTML = events.map((event, index) => {
    const isOrca = String(event?.provider || event?.source || '').toLowerCase() === 'orca'
      || String(event?.threadId || '').startsWith('orca:');
    const idLabel = isOrca
      ? `Orca sessionId: ${event.sessionId || String(event.threadId || '').replace(/^orca:/, '')}`
      : `threadId: ${event.threadId || ''}`;
    return `
    <div class="event" data-index="${index}" title="点击手动填入当前绑定的 Gemini 页">
      <div class="meta">
        <span>${escapeHtml(event.time || '')}</span>
        <span>${isOrca ? '[Orca] ' : ''}${escapeHtml(String(event.status || '').toUpperCase())}</span>
        <span>${escapeHtml(idLabel)}</span>
      </div>
      <div class="title">${escapeHtml(event.title || '(untitled)')}</div>
      <div class="summary">${escapeHtml(event.summary || '')}</div>
    </div>
  `;
  }).join('');
}

function renderPendingCallbacks(list) {
  pendingCallbacksState = Array.isArray(list) ? list : [];
  if (!els.pendingCallbacks) return;
  if (pendingCallbacksState.length === 0) {
    els.pendingCallbacks.innerHTML = '<div class="muted">暂无待回调</div>';
    return;
  }
  const now = Date.now();
  els.pendingCallbacks.innerHTML = pendingCallbacksState.map((item) => {
    const isAmbiguousSource = item.blockedReason === 'ambiguous_source';
    const isMissingSource = item.blockedReason === 'missing_source_session'
      || (!isAmbiguousSource && !item.targetChatUrl && item.threadId !== 'local-test');
    const isBlockedSource = isAmbiguousSource || isMissingSource;
    const remainingMs = Math.max(0, (Number(item.cooldownUntil) || 0) - now);
    const cooldownText = isBlockedSource
      ? '已拦截防串台'
      : (remainingMs > 0 ? `冷却中 ${Math.ceil(remainingMs / 1000)}s` : '就绪');
    const targetLabel = isAmbiguousSource
      ? '源会话不明确（ambiguous_source）'
      : (isMissingSource
          ? '缺少源会话 sourceUrl（missing_source_session）'
          : (item.targetChatTitle || item.targetChatId || item.targetChatUrl || '未知会话'));
    const created = item.createdAt
      ? new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour12: false })
      : '';
    const switchBtn = isBlockedSource
      ? `<button type="button" class="primary" data-pending-action="deliver-bound" data-id="${escapeHtml(item.id)}">投递到当前绑定页</button>`
      : `<button type="button" class="primary" data-pending-action="switch" data-id="${escapeHtml(item.id)}">立即切过去发</button>`;
    return `
      <div class="pending-item" data-pending-id="${escapeHtml(item.id)}">
        <div class="meta">
          <span>${escapeHtml(created)}</span>
          <span>${escapeHtml(cooldownText)}</span>
          <span>目标：${escapeHtml(targetLabel)}</span>
        </div>
        <div class="title" title="${escapeHtml(item.title || '')}">${escapeHtml(item.title || item.threadId || '(untitled)')}</div>
        <div class="actions">
          ${switchBtn}
          <button type="button" class="danger" data-pending-action="delete" data-id="${escapeHtml(item.id)}">${isBlockedSource ? '忽略删除' : '删除'}</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderPatrolStatus(status) {
  patrolStatusState = status;
  if (!els.patrolStatus) return;
  els.patrolStatus.textContent = `巡检状态：${describeCurrentPatrol()}`;
}

function describeCurrentPatrol() {
  if (!els.patrolStatus) return '暂无';
  const text = describePatrolStatus(patrolStatusState, pendingCallbacksState, Date.now());
  return text?.label || '暂无';
}

function renderGuardTimingInfo(current) {
  if (!els.guardTimingInfo || !current?.busyGuardSettings) return;
  const guard = current.busyGuardSettings;
  const secondsOf = (value, fallbackMs) => Math.round((Number(value) || fallbackMs) / 1000);
  els.guardTimingInfo.textContent = `巡检间隔 ${secondsOf(guard.patrolIntervalMs, 10000)}s · 自动切页倒计时 ${secondsOf(guard.switchCountdownMs, 5000)}s · 取消/打断冷却 ${secondsOf(guard.interruptCooldownMs, 120000)}s`;
}

async function sendRuntimeMessage(message) {
  return chrome.runtime.sendMessage(message);
}

async function refreshState() {
  try {
    const state = await sendRuntimeMessage({ target: 'background', type: 'get-state' });
    if (!state?.ok) return;
    settings = state.settings;
    updateStatusDisplay(state.sseStatus);
    renderBoundInfo(settings);
    renderMode(settings);
    renderCounts(state.counts);
    if (els.autoContinueEnabled) els.autoContinueEnabled.checked = settings.autoContinueEnabled !== false;
    if (els.autoApproveEnabled) els.autoApproveEnabled.checked = settings.autoApproveEnabled !== false;
    if (els.autoContinueMaxStreak && document.activeElement !== els.autoContinueMaxStreak) {
      els.autoContinueMaxStreak.value = String(Math.min(2000, Math.max(1, Number(settings.autoContinueMaxStreak) || 2000)));
    }
    if (els.autoContinueMaxDisplay) els.autoContinueMaxDisplay.textContent = String(Math.min(2000, Math.max(1, Number(settings.autoContinueMaxStreak) || 2000)));
    if (els.autoContinueStreak) els.autoContinueStreak.textContent = String(Number(state.autoContinueStreak) || 0);
    if (els.autoContinueDiag) {
      const diag = describeAutoContinueLast(state.autoContinueLast);
      const at = state.autoContinueLast?.at
        ? new Date(state.autoContinueLast.at).toLocaleTimeString('zh-CN', { hour12: false })
        : '';
      els.autoContinueDiag.textContent = at
        ? `最近检测 ${at}：${diag.summary}`
        : `最近检测：${diag.summary}`;
      els.autoContinueDiag.className = diag.isWarning ? 'warning' : 'muted';
    }
    if (els.autoContinueLast) {
      const last = state.autoContinueLast;
      const detailParts = [];
      if (last?.matchedSelector) detailParts.push(`节点=${last.matchedSelector}`);
      if (last?.tailPreview) detailParts.push(`末尾=${last.tailPreview}`);
      els.autoContinueLast.textContent = last && last.at
        ? `最近续跑 ${new Date(last.at).toLocaleTimeString('zh-CN', { hour12: false })}：${last.reason || last.action || ''}${last.fingerprint ? `（${last.fingerprint}）` : ''}${detailParts.length ? `｜${detailParts.join('｜')}` : ''}`
        : '';
    }
    if (els.autoMentionEnabled) els.autoMentionEnabled.checked = settings.autoMentionEnabled !== false;
    if (els.autoAppendChatAnchor) els.autoAppendChatAnchor.checked = settings.autoAppendChatAnchor !== false;
    if (els.autoMentionToolName && document.activeElement !== els.autoMentionToolName) {
      els.autoMentionToolName.value = settings.autoMentionToolName ?? 'Local Windows Dev Mcp';
    }
    if (els.deliveryInfo) {
      const d = state.lastDelivery;
      if (d && d.ok !== null && d.at) {
        const t = new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false });
        const actionText = d.action === 'sent'
          ? '已自动发送'
          : d.action === 'filled'
            ? '已填入待手动发送'
            : d.action === 'queued'
              ? '已排队等待页面空闲'
              : (d.action || '');
        els.deliveryInfo.textContent = d.ok
          ? `最近投递 ${t}：${actionText}${d.reason ? `（${d.reason}）` : ''}`
          : `最近投递失败 ${t}：${d.reason || '未知原因'}`;
        els.deliveryInfo.className = d.ok ? 'muted' : 'warning';
      } else {
        els.deliveryInfo.textContent = '尚未投递过事件';
      }
    }
    if (els.queueInfo) {
      els.queueInfo.textContent = state.pendingQueueCount > 0
        ? `Gemini 页面待处理队列：${state.pendingQueueCount} 条`
        : '';
    }
    if (els.blockOnEditing && settings.busyGuardSettings) {
      els.blockOnEditing.checked = settings.busyGuardSettings.blockOnEditing !== false;
      els.blockOnGenerating.checked = settings.busyGuardSettings.blockOnGenerating !== false;
      els.blockOnRecentActivity.checked = settings.busyGuardSettings.blockOnRecentActivity !== false;
    }
    if (els.bridgePanelVisible) {
      els.bridgePanelVisible.checked = settings.bridgePanelVisible !== false;
    }
    renderPendingCallbacks(state.pendingCallbacks || []);
    renderPatrolStatus(state.patrolStatus || null);
    renderGuardTimingInfo(settings);
    if (document.activeElement !== els.serverUrl) els.serverUrl.value = settings.serverUrl || '';
    if (document.activeElement !== els.localEventToken) els.localEventToken.value = settings.localEventToken || '';
    if (document.activeElement !== els.maxAutoPerThread) els.maxAutoPerThread.value = String(settings.maxAutoPerThread || 5);
    if (!eventsRendered) {
      eventsRendered = true;
      renderEvents(await getRecentEvents());
    }
  } catch (err) {
    updateStatusDisplay({ state: 'disconnected', message: err?.message || '后台未响应' });
  }
}

async function persistSettings(patch, message) {
  settings = await saveSettings(patch);
  setMessage(message || '已保存，正在重连本机 SSE 服务…');
  await sendRuntimeMessage({ target: 'background', type: 'reconfigure' }).catch(() => {});
  await refreshState();
}

async function bindCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = String(tab?.url || '');
  if (!tab?.id || !url.startsWith('https://gemini.google.com/')) {
    setMessage('请先把当前标签页切到 https://gemini.google.com 再点击绑定', true);
    return;
  }
  await persistSettings(
    { boundTabId: tab.id, boundTabUrl: url },
    `已绑定当前 Gemini 标签页（tabId=${tab.id}），只向该标签页推送`
  );
  await chrome.tabs.sendMessage(tab.id, { type: 't3-auto-continue-context-updated' }).catch(() => {});
}

els.serverUrl.addEventListener('change', () => {
  persistSettings({ serverUrl: els.serverUrl.value.trim() || 'http://127.0.0.1:18080' });
});
els.localEventToken.addEventListener('change', () => {
  persistSettings({ localEventToken: els.localEventToken.value.trim() });
});
els.maxAutoPerThread.addEventListener('change', () => {
  const value = Math.min(50, Math.max(1, Number(els.maxAutoPerThread.value) || 5));
  els.maxAutoPerThread.value = String(value);
  persistSettings({ maxAutoPerThread: value }, `已保存自动发送上限：${value} 次/threadId`);
});
els.autoContinueEnabled?.addEventListener('change', () => {
  persistSettings(
    { autoContinueEnabled: els.autoContinueEnabled.checked },
    els.autoContinueEnabled.checked ? '已开启自动续跑' : '已关闭自动续跑'
  );
});
els.autoApproveEnabled?.addEventListener('change', () => {
  persistSettings(
    { autoApproveEnabled: els.autoApproveEnabled.checked },
    els.autoApproveEnabled.checked ? '已开启自动同意页面允许/确认按钮' : '已关闭自动同意页面允许/确认按钮'
  );
});
els.autoContinueMaxStreak?.addEventListener('change', () => {
  const value = Math.min(2000, Math.max(1, Number(els.autoContinueMaxStreak.value) || 2000));
  els.autoContinueMaxStreak.value = String(value);
  persistSettings({ autoContinueMaxStreak: value }, `已保存连续自动续跑上限：${value} 次`);
});
els.btnResetAutoContinue?.addEventListener('click', async () => {
  await resetAutoContinueStreak();
  await sendRuntimeMessage({ target: 'background', type: 'auto-continue-reset' }).catch(() => {});
  setMessage('已重置连续自动续跑计数');
  await refreshState();
});
els.autoMentionEnabled?.addEventListener('change', () => {
  persistSettings(
    { autoMentionEnabled: els.autoMentionEnabled.checked },
    els.autoMentionEnabled.checked ? '已开启发送前自动 @ 挂载工具' : '已关闭发送前自动 @ 挂载工具'
  );
});
els.autoAppendChatAnchor?.addEventListener('change', () => {
  persistSettings(
    { autoAppendChatAnchor: els.autoAppendChatAnchor.checked },
    els.autoAppendChatAnchor.checked ? '已开启自动附带 [cb:<会话ID>] 锚点' : '已关闭自动附带 [cb:<会话ID>] 锚点'
  );
});
els.autoMentionToolName?.addEventListener('change', () => {
  const name = String(els.autoMentionToolName.value || '').trim();
  els.autoMentionToolName.value = name;
  persistSettings({ autoMentionToolName: name }, `已保存工具名称：${name || '（空，关闭挂载）'}`);
});
function persistBusyGuard(patch, message) {
  if (!settings) return;
  const nextGuard = { ...(settings.busyGuardSettings || {}), ...patch };
  persistSettings({ busyGuardSettings: nextGuard }, message || '已保存忙碌阻塞策略');
}
els.blockOnEditing?.addEventListener('change', () => {
  persistBusyGuard({ blockOnEditing: els.blockOnEditing.checked }, '已保存：编辑阻塞策略');
});
els.blockOnGenerating?.addEventListener('change', () => {
  persistBusyGuard({ blockOnGenerating: els.blockOnGenerating.checked }, '已保存：流式回复阻塞策略');
});
els.blockOnRecentActivity?.addEventListener('change', () => {
  persistBusyGuard({ blockOnRecentActivity: els.blockOnRecentActivity.checked }, '已保存：键鼠空闲保护策略');
});
els.bridgePanelVisible?.addEventListener('change', () => {
  const visible = els.bridgePanelVisible.checked;
  persistSettings(
    { bridgePanelVisible: visible },
    visible ? '已显示 Gemini 页面悬浮面板' : '已隐藏 Gemini 页面悬浮面板'
  );
});
els.btnResetPanelPosition?.addEventListener('click', () => {
  persistSettings({ bridgePanelPosition: null }, '已重置悬浮面板至默认位置');
});
els.pendingCallbacks?.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-pending-action]');
  if (!button) return;
  const id = button.getAttribute('data-id') || '';
  const action = button.getAttribute('data-pending-action');
  if (!id) return;
  if (action === 'delete') {
    await sendRuntimeMessage({ target: 'background', type: 'pending-delete', id }).catch(() => {});
    setMessage('已删除待回调记录');
    await refreshState();
    return;
  }
  if (action === 'deliver-bound') {
    button.disabled = true;
    button.textContent = '投递中…';
    setMessage('正在按确认投递到当前绑定页…');
    try {
      const result = await sendRuntimeMessage({ target: 'background', type: 'pending-deliver-bound', id });
      if (!result?.ok) throw new Error(result?.reason || '投递失败');
      setMessage(result.action === 'sent' ? '已投递并发送待回调' : '已填入绑定页输入框');
    } catch (err) {
      setMessage(`投递失败：${err?.message || err}`, true);
    }
    await refreshState();
    return;
  }
  if (action === 'switch') {
    button.disabled = true;
    button.textContent = '切换中…';
    setMessage('正在切换目标会话并发送待回调…');
    try {
      const result = await sendRuntimeMessage({ target: 'background', type: 'pending-switch-now', id });
      if (!result?.ok) throw new Error(result?.reason || '切换发送失败');
      setMessage(result.action === 'sent' ? '已切换并发送待回调' : '已切换并填入绑定页输入框');
    } catch (err) {
      setMessage(`切换发送失败：${err?.message || err}`, true);
    }
    await refreshState();
  }
});
els.btnToggleToken.addEventListener('click', () => {
  const isPassword = els.localEventToken.type === 'password';
  els.localEventToken.type = isPassword ? 'text' : 'password';
  els.btnToggleToken.textContent = isPassword ? '隐藏' : '显示';
});
els.btnBind.addEventListener('click', bindCurrentTab);
els.btnUnbind.addEventListener('click', () => {
  persistSettings({ boundTabId: null, boundTabUrl: '' }, '已解绑，不再向任何 Gemini 标签页推送');
});
for (const radio of els.modeRadios) {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    persistSettings({ mode: radio.value }, radio.value === 'full' ? '已切换到全自动模式' : '已切换到半自动模式');
  });
}
els.btnResetCounts.addEventListener('click', async () => {
  await resetThreadCounts();
  await refreshState();
  setMessage('已重置所有 threadId 的自动发送计数');
});
els.btnTest.addEventListener('click', async () => {
  setMessage('正在请求本机服务发送测试事件…');
  try {
    const result = await sendRuntimeMessage({ target: 'background', type: 'send-test' });
    if (!result?.ok) throw new Error(result?.error || '请求失败');
    setMessage('测试事件已发送，等待 SSE 推送到绑定页');
  } catch (err) {
    setMessage(`发送测试事件失败：${err?.message || err}`, true);
  }
});
els.events.addEventListener('click', async (evt) => {
  const card = evt.target.closest('.event');
  if (!card) return;
  const events = await getRecentEvents();
  const event = events[Number(card.dataset.index)];
  if (!event) return;
  if (!settings?.boundTabId) {
    setMessage('请先绑定目标 Gemini 标签页', true);
    return;
  }
  try {
    const result = await sendRuntimeMessage({ target: 'background', type: 'manual-fill-event', event });
    if (result?.action === 'filled' || result?.action === 'sent') setMessage('已手动填入绑定页输入框，请确认后发送');
    else if (result?.action === 'queued') setMessage(`已排队：${result.reason || '页面忙碌'}，空闲后填入`);
    else if (result?.action === 'rejected-target') setMessage(`已拒绝注入：当前会话不是绑定目标会话`, true);
    else if (result?.action === 'rejected-draft') setMessage('已拒绝注入：输入框已有未发送内容', true);
    else setMessage(`填入失败：${result?.reason || '未知原因'}`, true);
  } catch (err) {
    setMessage(`无法连接绑定页：${err?.message || err}（请确认该 Gemini 标签页仍然打开）`, true);
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.recentEvents) renderEvents(changes.recentEvents.newValue || []);
  if (changes.threadAutoCounts) renderCounts(changes.threadAutoCounts.newValue || {});
  if (changes.pendingCallbacks) {
    renderPendingCallbacks(changes.pendingCallbacks.newValue || []);
    renderPatrolStatus(patrolStatusState);
  }
  if (changes.patrolStatus) {
    patrolStatusState = changes.patrolStatus.newValue || null;
    renderPatrolStatus(patrolStatusState);
  }
});

refreshState();
setInterval(refreshState, 1000);
