(() => {
  try {
    const previousCleanup = window.__t3GeminiBridgeCleanup;
    if (typeof previousCleanup === 'function') previousCleanup();
    else {
      const staleObserver = window.__t3GeminiBridgeObserver;
      if (staleObserver && typeof staleObserver.disconnect === 'function') staleObserver.disconnect();
      const staleIntervals = Array.isArray(window.__t3GeminiBridgeIntervals) ? window.__t3GeminiBridgeIntervals : [];
      for (const timer of staleIntervals) clearInterval(timer);
      const staleTimeouts = Array.isArray(window.__t3GeminiBridgeTimeouts) ? window.__t3GeminiBridgeTimeouts : [];
      for (const timer of staleTimeouts) clearTimeout(timer);
      if (window.__t3GeminiBridgeMessageListener) {
        try { chrome.runtime.onMessage.removeListener(window.__t3GeminiBridgeMessageListener); } catch {}
      }
    }
  } catch {}

  const QUEUE_KEY = 'pendingEventQueue';
  const LAST_FILL_DIAG_KEY = 'lastFillDiag';
  const FILL_DIAG_HISTORY_KEY = 'fillDiagHistory';
  const MAX_PROCESSED_IDS = 400;
  const IDLE_RETRY_MS = 700;
  const SEND_WAIT_MS = 2500;
  const SETTLE_AFTER_FILL_MS = 260;
  const FILLED_TEXT_WAIT_MS = 1500;
  const AUTO_CONTINUE_COOLDOWN_MS = 4000;
  const AUTO_CONTINUE_POLL_MS = 5000;
  const AUTO_CONTINUE_STABLE_MS = 800;
  const ASSISTANT_TURN_SELECTOR = [
    'model-response',
    'response-container',
    'section[data-test-id="model-response"]'
  ].join(', ');
  const USER_TURN_SELECTOR = [
    'user-query',
    'user-message',
    'user-message-content',
    '.user-query-container',
    'section[data-test-id="user-query"]'
  ].join(', ');
  const ASSISTANT_MESSAGE_SELECTORS = [
    'section[data-test-id="model-response"]',
    'section[data-test-id="model-response"] [data-model-response-turn-id]',
    'model-response [id^="model-response-message-content"]',
    '[id^="model-response-message-content"]',
    'model-response message-content .markdown',
    'model-response message-content',
    'model-response .model-response-text',
    'response-container .model-response-text',
    'response-container message-content .markdown',
    'response-container message-content',
    'model-response .markdown',
    'model-response [data-test-id="response-content"]',
    'model-response .response-content',
    '.response-container .response-content',
    'model-response',
    '[data-test-id="response-content"]',
    '.model-response-text',
    'message-content',
    'model-response-message-content',
    '.markdown'
  ];
  const INFLIGHT_SEND_LOCK_TTL_MS = 15000;
  const rules = globalThis.T3AutoContinueRules || null;
  const mentionPrefix = globalThis.T3MentionPrefix || null;
  const observerHelpers = globalThis.T3ContentObserverHelpers || null;
  const autoApproveCore = globalThis.T3AutoApproveCore || null;
  const floatingPanelCore = globalThis.T3FloatingPanelCore || null;
  const floatingPanelView = globalThis.T3FloatingPanelView || null;
  const routeQueue = globalThis.T3BridgeRouteQueue || null;
  const pendingConsumption = globalThis.T3PendingConsumption || null;
  const OWN_UI_SELECTOR = '#t3-gemini-bridge-toast, #t3-auto-continue-bar, #t3-bridge-switch-bar, #t3-switch-countdown-bar, #t3-pending-indicator, #t3-quick-continue-group, #t3-quick-continue-btn, #t3-append-continue-btn, #t3-bridge-status-wrap, #t3-bridge-status-dot, #t3-bridge-status-tooltip, #t3-bridge-panel, #t3-bridge-panel-header, #t3-bridge-panel-toggle, #t3-bridge-panel-body, #t3-bridge-panel-actions, #t3-bridge-panel-metrics, #t3-bridge-panel-feed, #t3-bridge-panel-approve-toggle, #t3-bridge-panel-refresh';
  const GEMINI_OWN_UI_IDS = new Set(['t3-bridge-switch-bar', 't3-switch-countdown-bar', 't3-pending-indicator', 't3-auto-continue-bar', 't3-quick-continue-group', 't3-quick-continue-btn', 't3-append-continue-btn', 't3-bridge-status-wrap', 't3-bridge-status-dot', 't3-bridge-status-tooltip', 't3-bridge-panel', 't3-bridge-panel-header', 't3-bridge-panel-toggle', 't3-bridge-panel-body', 't3-bridge-panel-actions', 't3-bridge-panel-metrics', 't3-bridge-panel-feed', 't3-bridge-panel-approve-toggle', 't3-bridge-panel-refresh']);
  const QUICK_CONTINUE_GROUP_ID = 't3-quick-continue-group';
  const QUICK_CONTINUE_BTN_ID = 't3-quick-continue-btn';
  const APPEND_CONTINUE_BTN_ID = 't3-append-continue-btn';
  const BRIDGE_STATUS_WRAP_ID = 't3-bridge-status-wrap';
  const BRIDGE_STATUS_DOT_ID = 't3-bridge-status-dot';
  const BRIDGE_STATUS_TOOLTIP_ID = 't3-bridge-status-tooltip';
  const BRIDGE_PANEL_ID = 't3-bridge-panel';
  const BRIDGE_PANEL_HEADER_ID = 't3-bridge-panel-header';
  const BRIDGE_PANEL_TOGGLE_ID = 't3-bridge-panel-toggle';
  const BRIDGE_PANEL_BODY_ID = 't3-bridge-panel-body';
  const BRIDGE_PANEL_ACTIONS_ID = 't3-bridge-panel-actions';
  const BRIDGE_PANEL_METRICS_ID = 't3-bridge-panel-metrics';
  const BRIDGE_PANEL_FEED_ID = 't3-bridge-panel-feed';
  const BRIDGE_PANEL_APPROVE_TOGGLE_ID = 't3-bridge-panel-approve-toggle';
  const BRIDGE_PANEL_REFRESH_ID = 't3-bridge-panel-refresh';

  const processedEventIds = new Set();
  const queuedIds = new Set();
  const inFlightEventIds = new Set();
  const inFlightSendKeys = new Set();
  let pendingQueue = [];
  let processing = false;
  let idleTimer = null;
  let toastTimer = null;
  let observer = null;
  let observerTimer = null;
  let storageReady = Promise.resolve();
  let autoContinueConfig = { enabled: true, maxStreak: 2000, bound: false, streak: 0 };
  let autoContinuePollTimer = null;
  let autoContinuePending = null;
  let autoContinueCountdownTimer = null;
  let autoContinueLastFingerprint = '';
  let autoContinueBar = null;
  let quickContinueGroup = null;
  let quickContinueBtn = null;
  let appendContinueBtn = null;
  let bridgeStatusWrap = null;
  let bridgeStatusDot = null;
  let bridgeStatusTooltip = null;
  let bridgeStatusSummary = {
    sseStatus: { state: 'disconnected', message: '未连接', at: 0 },
    bound: false,
    boundTabUrl: '',
    currentChatId: '',
    pendingCount: 0,
    runningTasksCount: 0,
    geminiWebRunning: 0,
    geminiWebQueued: 0,
    runningTasksDetail: { t3: 0, orca: 0, orcaWatching: 0, jobs: 0, geminiWebRunning: 0, geminiWebQueued: 0, pending: 0 }
  };
  let reverseDispatchWatcherTimer = null;
  let activeReverseDispatchTask = null;
  let lastReportedDocumentTitle = '';
  let quickContinueInFlight = false;
  let quickContinueFeedbackTimer = null;
  let appendContinueInFlight = false;
  let appendContinueFeedbackTimer = null;
  let autoContinueProgrammaticSend = false;
  let assistantBaselineReady = false;
  const assistantTurnTracker = observerHelpers?.createAssistantTurnTracker
    ? observerHelpers.createAssistantTurnTracker()
    : null;
  let assistantMutationAt = 0;
  let assistantMutationCheckTimer = null;
  let assistantStableTimer = null;
  let assistantSignature = '';
  let assistantCheckRunning = false;
  let assistantCheckQueued = false;
  let assistantBaselineRefreshTimer = null;
  let assistantEpoch = 0;
  let lastMatchedSelector = '';
  let lastAssistantTailText = '';
  let lastAssistantFingerprint = '';
  let lastGuardDiagKey = '';
  let lastGuardDiagAt = 0;
  let generationSeenAt = 0;
  let queuePollTimer = null;
  let autoContinueFireTimer = null;
  let onMessageListener = null;
  let initialized = false;
  let lastUserActivityAt = 0;
  let pendingCallbacks = [];
  let patrolStatus = null;
  let pendingIndicator = null;
  let pendingIndicatorExpanded = false;
  let pendingCooldownTick = null;
  let switchBar = null;
  let countdownBar = null;
  let activeSwitchResolve = null;
  let activeSwitchCleanup = null;
  let currentGuardSettings = null;
  let pendingSwitchOperation = null;
  let pendingSwitchCancelled = false;
  let boundTabConfirmed = false;
  let boundTabUrl = '';
  let lastUrlEventReported = '';
  let lastFillDiag = null;
  let autoAppendChatAnchorEnabled = true;
  let autoApproveEnabled = true;
  let bridgePanelVisible = true;
  let bridgePanelCollapsed = false;
  let bridgePanelPosition = null;
  let bridgePanelFeedTab = 'all';
  let bridgePanelEl = null;
  let bridgePanelViewInstance = null;
  let bridgePanelRefreshBtn = null;
  let panelRefreshResetTimer = null;
  let persistPanelTimer = null;
  let pendingPanelSettingsPatch = null;
  let themeObserver = null;
  let colorSchemeMediaQuery = null;
  let onColorSchemeChange = null;
  const localPanelFeed = floatingPanelCore?.createLocalFeedBuffer
    ? floatingPanelCore.createLocalFeedBuffer(12)
    : null;
  let autoApproveScanTimer = null;
  const autoApproveCooldown = autoApproveCore?.createApproveCooldownTracker
    ? autoApproveCore.createApproveCooldownTracker(4000)
    : null;

  function recordPanelFeedEvent(entry) {
    if (!localPanelFeed || !entry) return;
    localPanelFeed.push({
      ts: now(),
      ...entry
    });
    if (typeof renderBridgePanel === 'function') renderBridgePanel();
  }

  function scanAndClickAutoApprove() {
    if (!autoApproveEnabled || !autoApproveCore) return false;
    let buttons;
    try {
      buttons = document.querySelectorAll('button, [role="button"]');
    } catch {
      return false;
    }
    const stamp = now();
    const candidate = autoApproveCore.selectBestApproveCandidate(buttons, {
      isVisible,
      isOwnUi: isOwnUiNode,
      isCoolingDown: (el) => Boolean(autoApproveCooldown && autoApproveCooldown.isCoolingDown(el, stamp))
    });
    if (!candidate || !candidate.element) return false;
    if (autoApproveCooldown) autoApproveCooldown.markClicked(candidate.element, stamp);
    try {
      candidate.element.click();
      showToast(`已自动同意授权：${candidate.label || '允许'}`, 1800);
      recordPanelFeedEvent({
        tag: '同意',
        status: 'APPROVED',
        title: `已自动点击「${candidate.label || '允许'}」`,
        detail: candidate.kind === 'always_allow' ? '已自动选择始终允许' : '页面确认卡片自动放行',
        tone: 'success'
      });
      return true;
    } catch {
      return false;
    }
  }

  function scheduleAutoApproveScan(delayMs = 220) {
    if (!autoApproveEnabled || !autoApproveCore) return;
    if (autoApproveScanTimer) return;
    autoApproveScanTimer = setTimeout(() => {
      autoApproveScanTimer = null;
      scanAndClickAutoApprove();
    }, Math.max(50, Number(delayMs) || 220));
  }

  const userActivityWheelHandler = (event) => recordRealUserActivity(event);
  const userActivityTrustedHandler = (event) => recordRealUserActivity(event);
  const onStorageChanged = (changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.busyGuardSettings) {
      currentGuardSettings = routeQueue?.normalizeBusyGuardSettings
        ? routeQueue.normalizeBusyGuardSettings(changes.busyGuardSettings.newValue)
        : changes.busyGuardSettings.newValue;
    }
    if (changes.pendingCallbacks) {
      updatePendingCallbacks(changes.pendingCallbacks.newValue || []);
      if (!boundTabConfirmed) refreshBoundStateFromStorage();
    }
    if (changes.patrolStatus) {
      patrolStatus = changes.patrolStatus.newValue || null;
      renderPendingIndicator();
    }
    if (changes.boundTabId || changes.boundTabUrl) {
      if (changes.boundTabId && !changes.boundTabId.newValue) {
        boundTabConfirmed = false;
        boundTabUrl = '';
        bridgeStatusSummary = {
          ...bridgeStatusSummary,
          bound: false,
          boundTabId: null,
          boundTabUrl: ''
        };
        renderPendingIndicator();
        if (typeof renderBridgeStatusDot === 'function') renderBridgeStatusDot();
      }
      refreshBoundStateFromStorage();
    }
    if (changes.mode) {
      bridgeStatusSummary = { ...bridgeStatusSummary, mode: changes.mode.newValue || 'semi' };
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.autoContinueEnabled) {
      autoContinueConfig.enabled = changes.autoContinueEnabled.newValue !== false;
      bridgeStatusSummary = { ...bridgeStatusSummary, autoContinueEnabled: autoContinueConfig.enabled };
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.autoContinueStreak) {
      const streak = Math.max(0, Number(changes.autoContinueStreak.newValue) || 0);
      autoContinueConfig.streak = streak;
      bridgeStatusSummary = { ...bridgeStatusSummary, autoContinueStreak: streak };
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.autoContinueMaxStreak) {
      const maxStreak = Math.min(2000, Math.max(1, Number(changes.autoContinueMaxStreak.newValue) || 2000));
      autoContinueConfig.maxStreak = maxStreak;
      bridgeStatusSummary = { ...bridgeStatusSummary, autoContinueMaxStreak: maxStreak };
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.autoAppendChatAnchor) {
      autoAppendChatAnchorEnabled = changes.autoAppendChatAnchor.newValue !== false;
    }
    if (changes.autoApproveEnabled) {
      autoApproveEnabled = changes.autoApproveEnabled.newValue !== false;
      if (autoApproveEnabled) scheduleAutoApproveScan(100);
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.bridgePanelVisible) {
      bridgePanelVisible = changes.bridgePanelVisible.newValue !== false;
      if (typeof syncBridgePanelVisibility === 'function') syncBridgePanelVisibility();
    }
    if (changes.bridgePanelCollapsed) {
      bridgePanelCollapsed = changes.bridgePanelCollapsed.newValue === true;
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
    if (changes.bridgePanelPosition) {
      bridgePanelPosition = changes.bridgePanelPosition.newValue || null;
      if (typeof applyBridgePanelPosition === 'function') applyBridgePanelPosition();
    }
    if (changes.recentEvents) {
      bridgeStatusSummary = { ...bridgeStatusSummary, recentEvents: changes.recentEvents.newValue || [] };
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
    }
  };

  const INPUT_SELECTORS = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"][role="textbox"]',
    'rich-textarea [contenteditable="true"]:not(.ql-clipboard)',
    'rich-textarea [contenteditable]:not([contenteditable="false"]):not(.ql-clipboard)',
    '.ql-editor[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable]:not([contenteditable="false"]):not(.ql-clipboard)[aria-label*="Gemini" i]',
    'div[contenteditable]:not([contenteditable="false"]):not(.ql-clipboard)',
    'textarea'
  ];
  const STOP_SELECTORS = [
    'button.stop-button',
    'button[data-test-id="stop-button"]',
    'button[data-testid="stop-button"]',
    'button[data-test-id="stop-response"]',
    'button[data-testid="stop-response"]',
    'button[data-test-id="stop"]',
    'button[data-testid="stop"]',
    'button[aria-label="Stop response"]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop"]',
    'button[aria-label="停止回答"]',
    'button[aria-label="停止生成"]',
    'button[aria-label="停止"]',
    'button.stop-button[aria-label]'
  ];
  const SEND_SELECTORS = [
    'button.send-button',
    'button[data-test-id="send-button"]',
    'button[data-testid="send-button"]',
    'button[aria-label="Send message"]',
    'button[aria-label="Send now"]',
    'button[aria-label="Send prompt"]',
    'button[aria-label="发送消息"]',
    'button[aria-label="发送提示"]',
    'button[aria-label="发送"]',
    'button[aria-label="提交"]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="发送"]',
    'button[aria-label*="提交"]',
    'button[data-test-id*="send" i]',
    'button[data-testid*="send" i]',
    '[role="button"][data-test-id*="send" i]',
    '[role="button"][data-testid*="send" i]',
    '[role="button"][aria-label*="Send" i]',
    '[role="button"][aria-label*="Submit" i]',
    '[role="button"][aria-label*="发送"]',
    '[role="button"][aria-label*="提交"]',
    'button[title*="发送"]',
    'button[title*="Send" i]'
  ];

  function isExtensionOwnUiElement(el) {
    if (!el) return false;
    if (typeof isOwnUiNode === 'function' && isOwnUiNode(el)) return true;
    if (el.getAttribute?.('data-t3-own-ui') === '1') return true;
    if (el.closest?.('[data-t3-own-ui="1"]')) return true;
    const id = String(el.id || '');
    if (id && (id.startsWith('t3-') || (typeof GEMINI_OWN_UI_IDS !== 'undefined' && GEMINI_OWN_UI_IDS.has(id)))) return true;
    return false;
  }

  function now() {
    return Date.now();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects().length === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.classList?.contains('ql-clipboard') || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return !el.disabled && !el.readOnly;
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    return el.isContentEditable || el.getAttribute('contenteditable') === 'true';
  }

  function findFirstVisible(selectors, predicate = null) {
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        if (predicate && !predicate(el)) continue;
        return el;
      }
    }
    return null;
  }

  function findInput() {
    return findFirstVisible(INPUT_SELECTORS, isEditable);
  }

  function findStopButton() {
    return findFirstVisible(STOP_SELECTORS, (el) => {
      if (isExtensionOwnUiElement(el)) return false;
      if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') return false;
      // Never match unrelated buttons such as "Open sidebar" or "Upload file".
      if (el.closest?.('rich-textarea, [contenteditable="true"], header, nav, [role="navigation"]')) return false;
      if (observerHelpers?.isStopButtonDescriptor) {
        return observerHelpers.isStopButtonDescriptor({
          ariaLabel: el.getAttribute('aria-label') || '',
          testId: el.getAttribute('data-test-id') || el.getAttribute('data-testid') || '',
          text: el.textContent || '',
          className: typeof el.className === 'string' ? el.className : ''
        });
      }
      const aria = String(el.getAttribute('aria-label') || '').trim();
      const testId = String(el.getAttribute('data-test-id') || el.getAttribute('data-testid') || '').trim();
      const text = String(el.textContent || '').trim();
      const className = typeof el.className === 'string' ? el.className : '';
      if (/stop-button/i.test(className) || /stop-button/i.test(testId)) return true;
      if (/^(?:stop(?:\s+response|\s+generating)?|停止(?:回答|生成)?|暂停)$/i.test(aria)) return true;
      if (/^(?:stop|停止|暂停)$/i.test(text)) return true;
      if (/^(?:stop|stop-button|stop-response|stop-generating)$/i.test(testId)) return true;
      return false;
    });
  }

  function findSendButton() {
    return findFirstVisible(SEND_SELECTORS, (el) => {
      if (isExtensionOwnUiElement(el)) return false;
      if (el.closest?.('header, nav, [role="navigation"]')) return false;
      const aria = el.getAttribute('aria-label') || '';
      const testId = el.getAttribute('data-test-id') || el.getAttribute('data-testid') || '';
      const title = el.getAttribute('title') || '';
      const text = el.textContent || '';
      const className = typeof el.className === 'string' ? el.className : '';
      const label = `${aria} ${testId} ${text} ${title}`;
      if (/stop|停止|暂停|cancel|取消|delete|删除|edit|修改/i.test(label)) return false;
      if (!/send|submit|发送|提交|send-button/i.test(`${label} ${className}`)) return false;
      return true;
    });
  }

  // Direct plain-text @ prefix, no dropdown probing or waiting.
  function withMentionPrefix(toolName, bodyText) {
    if (mentionPrefix?.withMention) return mentionPrefix.withMention(toolName, bodyText);
    const name = normalizeAutoText(toolName).replace(/^@+/, '');
    const body = String(bodyText ?? '').replace(/^\s+/, '');
    if (!name || !body) return body;
    const prefix = `@${name}`;
    if (body.startsWith(prefix) && /[\s\u00a0]/.test(body.charAt(prefix.length))) return body;
    return `${prefix} ${body}`;
  }

  function normalizeTargetChatUrl(value) {
    if (pendingConsumption?.normalizeGeminiChatUrl) {
      return pendingConsumption.normalizeGeminiChatUrl(value);
    }
    if (routeQueue?.normalizeChatUrl) return routeQueue.normalizeChatUrl(value);
    try {
      const parsed = new URL(String(value || ''));
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return '';
      const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i.exec(parsed.pathname);
      return match ? `https://gemini.google.com/app/${encodeURIComponent(decodeURIComponent(match[1]))}` : '';
    } catch {
      return '';
    }
  }

  function isCurrentChatTarget(targetChatUrl) {
    const target = normalizeTargetChatUrl(targetChatUrl);
    const current = normalizeTargetChatUrl(location.href);
    return Boolean(target && current && target === current);
  }

  function isExpectedConversationMatched(targetChatUrl, expectedConversationId = '') {
    if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) return false;
    const expectedId = String(expectedConversationId || '').trim();
    if (!expectedId) return Boolean(targetChatUrl);
    const pathname = typeof window !== 'undefined' && window?.location?.pathname
      ? String(window.location.pathname)
      : (typeof location !== 'undefined' && location?.pathname ? String(location.pathname) : '');
    if (!pathname) return Boolean(targetChatUrl && isCurrentChatTarget(targetChatUrl));
    let decodedPath = pathname;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {}
    return pathname.includes(expectedId) || decodedPath.includes(expectedId);
  }

  function getInputText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      return sanitizeVisibleInputText(el.value || '');
    }
    // innerText reflects rendered text; sanitize before fallback so "\n" or
    // zero-width placeholders do not block reading textContent.
    const rendered = sanitizeVisibleInputText(typeof el.innerText === 'string' ? el.innerText : '');
    if (rendered) return rendered;
    return sanitizeVisibleInputText(typeof el.textContent === 'string' ? el.textContent : '');
  }

  function sanitizeVisibleInputText(value) {
    return String(value ?? '')
      .replace(/[\uFEFF\u200B-\u200F\u2060-\u206F]/g, '')
      .replace(/\u00a0/g, ' ')
      .trim();
  }

  function normalizeInputComparable(value) {
    return sanitizeVisibleInputText(value).replace(/\s+/g, ' ').trim();
  }

  function inputTextMatchesExpected(actualText, expectedText) {
    const actual = normalizeInputComparable(actualText);
    const expected = normalizeInputComparable(expectedText);
    if (!actual || !expected) return false;
    const withoutLeadingMentionAt = (value) => value.replace(/^@\s*/, '');
    const expectedBody = withoutLeadingMentionAt(expected);
    const actualBody = withoutLeadingMentionAt(actual);
    if (!expectedBody) return false;
    const compact = (value) => value.replace(/\s+/g, '');
    const expectedCompact = compact(expectedBody);
    const actualCompact = compact(actualBody);
    if (!expectedCompact || !actualCompact) return false;
    if (actualCompact === expectedCompact) return true;
    // Short payloads (e.g. "继续" or "@tool 继续") must match exactly after
    // normalizing whitespace and leading '@', so duplicated text is always rejected.
    if (expectedCompact.length <= 32) return false;
    const headLen = Math.min(24, expectedCompact.length);
    const tailLen = Math.min(24, expectedCompact.length);
    if (!actualCompact.startsWith(expectedCompact.slice(0, headLen))) return false;
    if (!actualCompact.endsWith(expectedCompact.slice(-tailLen))) return false;
    // Gemini turns a leading @mention into a chip whose innerText may omit
    // the literal '@' and wrap the tool name in zero-width markers. Allow
    // a small delta, while strictly rejecting truncation or concatenation.
    const minCompactLength = Math.max(1, expectedCompact.length - 8);
    const maxCompactLength = expectedCompact.length + 12;
    return actualCompact.length >= minCompactLength && actualCompact.length <= maxCompactLength;
  }

  function hasBlockingDraftInput(inputOverride = null) {
    const input = inputOverride || findInput();
    if (!input) return false;
    const text = getInputText(input);
    return pendingConsumption?.hasBlockingDraftText
      ? pendingConsumption.hasBlockingDraftText(text)
      : String(text || '').trim().length > 0;
  }

  function isOwnedExtensionDraft(currentText, expectedText) {
    const current = normalizeInputComparable(currentText);
    const expected = normalizeInputComparable(expectedText);
    if (!current || !expected) return false;
    if (inputTextMatchesExpected(current, expected)) return true;
    const withoutLeadingMentionAt = (value) => value.replace(/^@\s*/, '');
    const compact = (value) => withoutLeadingMentionAt(value).replace(/\s+/g, '');
    const currentCompact = compact(current);
    const expectedCompact = compact(expected);
    if (!currentCompact || !expectedCompact) return false;
    if (currentCompact.length >= 6 && expectedCompact.startsWith(currentCompact)) return true;
    const anchorLen = Math.min(24, expectedCompact.length);
    if (anchorLen >= 6 && currentCompact.startsWith(expectedCompact.slice(0, anchorLen))) {
      // Only treat repeated/corrupted copies of expectedCompact as extension-owned
      // if removing all expectedCompact occurrences leaves no unrelated user text.
      const remainder = currentCompact.split(expectedCompact).join('');
      if (remainder.length === 0 || expectedCompact.startsWith(remainder)) return true;
    }
    return false;
  }

  function recordFillDiag(entry) {
    const diag = {
      at: now(),
      callbackId: String(entry?.callbackId || ''),
      eventId: String(entry?.eventId || ''),
      threadId: String(entry?.threadId || ''),
      stage: String(entry?.stage || ''),
      ok: Boolean(entry?.ok),
      action: String(entry?.action || ''),
      reason: String(entry?.reason || ''),
      beforeLen: Number(entry?.beforeLen) || 0,
      clearedLen: Number(entry?.clearedLen) || 0,
      afterLen: Number(entry?.afterLen) || 0,
      expectedLen: Number(entry?.expectedLen) || 0,
      matched: Boolean(entry?.matched),
      cleanedUp: Boolean(entry?.cleanedUp),
      inputTag: String(entry?.inputTag || ''),
      inputClass: String(entry?.inputClass || ''),
      execInserted: Boolean(entry?.execInserted),
      afterExecLen: Number(entry?.afterExecLen) || 0,
      usedFallback: Boolean(entry?.usedFallback),
      afterFallbackLen: Number(entry?.afterFallbackLen) || 0,
      targetChatUrl: String(entry?.targetChatUrl || ''),
      sendBtnFound: Boolean(entry?.sendBtnFound),
      sendBtnEnabled: Boolean(entry?.sendBtnEnabled),
      sendBtnId: String(entry?.sendBtnId || ''),
      sendBtnLabel: String(entry?.sendBtnLabel || ''),
      sendMethod: String(entry?.sendMethod || ''),
      visibilityState: String(entry?.visibilityState || (typeof document !== 'undefined' ? document.visibilityState || '' : ''))
    };
    lastFillDiag = diag;
    try {
      const logFn = diag.ok ? console.info : console.warn;
      logFn?.('[T3Bridge][fill]', JSON.stringify(diag));
    } catch {}
    try {
      chrome.storage.local.get(FILL_DIAG_HISTORY_KEY)
        .then((stored) => {
          const prev = Array.isArray(stored?.[FILL_DIAG_HISTORY_KEY]) ? stored[FILL_DIAG_HISTORY_KEY] : [];
          const next = [...prev, diag].slice(-20);
          return chrome.storage.local.set({
            [LAST_FILL_DIAG_KEY]: diag,
            [FILL_DIAG_HISTORY_KEY]: next
          });
        })
        .catch(() => {});
    } catch {}
    try {
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'fill-diag-report',
        diag
      }).catch(() => {});
    } catch {}
    return diag;
  }

  function isGenerating() {
    return Boolean(findStopButton());
  }

  function findLastUserMessageNode() {
    const selectors = [
      'section[data-test-id="user-query"]',
      'user-query',
      '[data-turn="user"]',
      '[data-message-author-role="user"]',
      'user-message',
      'user-message-content',
      '.user-query-container'
    ];
    const nodes = [];
    const seen = new Set();
    for (const selector of selectors) {
      let matches;
      try {
        matches = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const node of matches) {
        if (!node || seen.has(node) || !isVisible(node)) continue;
        if (node.closest(ASSISTANT_TURN_SELECTOR)) continue;
        seen.add(node);
        nodes.push(node);
      }
    }
    if (nodes.length === 0) return null;
    // Use the last node in document order; sort via compareDocumentPosition.
    nodes.sort((a, b) => {
      if (a === b || typeof a.compareDocumentPosition !== 'function') return 0;
      const position = a.compareDocumentPosition(b);
      const FOLLOWING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
      const PRECEDING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_PRECEDING : 2;
      if (position & FOLLOWING) return -1;
      if (position & PRECEDING) return 1;
      return 0;
    });
    return nodes[nodes.length - 1];
  }

  function isLatestAssistantAfterLastUser(node) {
    if (!node) return false;
    const lastUserNode = findLastUserMessageNode();
    if (!lastUserNode) return true;
    if (observerHelpers?.isNodeAfterLastUser) {
      return observerHelpers.isNodeAfterLastUser(node, lastUserNode);
    }
    return isNodeAfterLastUserFallback(node, lastUserNode);
  }

  function isNodeAfterLastUserFallback(latestNode, lastUserNode) {
    if (!latestNode) return false;
    if (!lastUserNode) return true;
    if (latestNode === lastUserNode) return false;
    if (typeof latestNode.contains === 'function' && latestNode.contains(lastUserNode)) return false;
    if (typeof lastUserNode.contains === 'function' && lastUserNode.contains(latestNode)) return false;
    if (typeof latestNode.compareDocumentPosition !== 'function') return true;
    const position = latestNode.compareDocumentPosition(lastUserNode);
    if (position === 0) return false;
    const PRECEDING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_PRECEDING : 2;
    const FOLLOWING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
    if (position & PRECEDING) return true;
    if (position & FOLLOWING) return false;
    return false;
  }

  function hasApprovalOrChoiceCard() {
    const isOwnUi = (el) => (
      Boolean(el && (isAutoContinueBar(el)
        || el.closest?.('#t3-gemini-bridge-toast, #t3-auto-continue-bar')
        || el.id === 't3-gemini-bridge-toast'
        || el.id === 't3-auto-continue-bar'))
    );
    const isRelevantVisible = (el) => isVisible(el) && !isOwnUi(el);
    const selectors = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      'mat-dialog-container',
      'confirmation-card',
      'button[data-test-id*="confirm" i]',
      'button[data-test-id*="approve" i]',
      'button[data-test-id*="allow" i]',
      'button[data-test-id*="deny" i]',
      'button[data-test-id*="reject" i]',
      'button[aria-label*="Approve" i]',
      'button[aria-label*="Allow" i]',
      'button[aria-label*="批准"]',
      'button[aria-label*="允许"]',
      'button[aria-label*="同意"]',
      'button[aria-label*="确认"]',
      'button[aria-label*="取消操作"]'
    ];
    for (const selector of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (isRelevantVisible(el)) return true;
      }
    }
    const actionTexts = document.querySelectorAll('button, [role="button"]');
    for (const el of actionTexts) {
      if (!isRelevantVisible(el)) continue;
      const label = `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.trim();
      if (!label) continue;
      const inDialog = Boolean(el.closest('[role="dialog"], [role="alertdialog"], mat-dialog-container'));
      if (observerHelpers?.isConfirmationActionLabel
        ? observerHelpers.isConfirmationActionLabel(label, { inDialog })
        : /^(批准|允许|授权|确认执行|确认操作|始终允许|仅此一次|拒绝|不允许|allow once|allow always|approve|approve once|deny|reject|run|execute)$/i.test(label)) {
        return true;
      }
    }
    const optionGroups = document.querySelectorAll('[role="radiogroup"], [role="listbox"], [role="tablist"]');
    for (const group of optionGroups) {
      if (!isRelevantVisible(group)) continue;
      if (group.closest('rich-textarea, [contenteditable="true"]')) continue;
      if (group.querySelectorAll('[role="radio"], [role="option"], [role="tab"]').length >= 2) return true;
    }
    return false;
  }

  function getInputPendingText() {
    const input = findInput();
    return input ? getInputText(input) : '';
  }

  function isAutoContinueBar(node) {
    return Boolean(node && autoContinueBar && (node === autoContinueBar || autoContinueBar.contains(node)));
  }

  function isOwnUiNode(node) {
    if (!node) return false;
    if (node.host && node.host !== node) {
      return isOwnUiNode(node.host);
    }
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      if (root && root.host && root.host !== node) return isOwnUiNode(root.host);
      return false;
    }
    if (isAutoContinueBar(el)) return true;
    if (el.id && GEMINI_OWN_UI_IDS.has(el.id)) return true;
    if (el.getAttribute?.('data-t3-own-ui') === '1') return true;
    if (el.closest?.(OWN_UI_SELECTOR)) return true;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    if (root && root.host && root.host !== el) {
      return isOwnUiNode(root.host);
    }
    return false;
  }

  function isOwnUiEvent(event) {
    if (!event) return false;
    if (typeof event.composedPath === 'function') {
      try {
        const path = event.composedPath();
        if (Array.isArray(path)) {
          for (const node of path) {
            if (!node) continue;
            if (node.id === BRIDGE_PANEL_ID || (node.id && GEMINI_OWN_UI_IDS.has(node.id))) return true;
            if (node.getAttribute?.('data-t3-own-ui') === '1') return true;
            if (node.host && isOwnUiNode(node.host)) return true;
          }
        }
      } catch {}
    }
    return isOwnUiNode(event.target);
  }

  function recordUserActivity() {
    lastUserActivityAt = now();
  }

  let lastUserHintSentAt = 0;
  function recordRealUserActivity(event) {
    if (!event || !event.isTrusted) return;
    if (autoContinueProgrammaticSend || processing) return;
    if (isOwnUiEvent(event)) return;
    recordUserActivity();
    const stamp = now();
    if (stamp - lastUserHintSentAt >= 1200) {
      lastUserHintSentAt = stamp;
      reportSessionHint(true);
    }
  }

  function reportLocationIfChanged() {
    const currentTitle = String(typeof document !== 'undefined' ? (document.title || '') : '').trim();
    const urlChanged = location.href !== lastUrlEventReported;
    const titleChanged = Boolean(currentTitle && currentTitle !== lastReportedDocumentTitle && !/^google\s*gemini$/i.test(currentTitle));
    if (!urlChanged && !titleChanged) return;
    lastReportedDocumentTitle = currentTitle;
    if (urlChanged) {
      lastUrlEventReported = location.href;
      lastUserActivityAt = 0;
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'tab-url-changed',
        url: location.href
      }).catch(() => {});
    }
    reportSessionHint();
    if (typeof renderBridgeStatusDot === 'function') renderBridgeStatusDot();
  }

  let lastSubmitFingerprint = '';
  let lastSubmitSentAt = 0;
  let pendingNewChatSubmit = null;

  function isExtensionCallbackMessage(text) {
    return /\[(?:T3|Orca)回调\]/i.test(String(text || ''));
  }

  function hasCallbackAnchorTag(text) {
    return /\[cb:\s*[A-Za-z0-9._-]+\s*\]/i.test(String(text || ''));
  }

  function extractCurrentChatIdFromUrl(urlValue = '') {
    const normalized = normalizeTargetChatUrl(urlValue || (typeof location !== 'undefined' ? location.href : ''));
    if (!normalized) return '';
    return normalized.split('/app/')[1] || '';
  }

  function shouldAppendCallbackAnchor(text, chatId, options = {}) {
    if (options.enabled === false) return false;
    const safeId = String(chatId || '').trim();
    const body = String(text || '').trim();
    if (!safeId || !body) return false;
    if (isExtensionCallbackMessage(body)) return false;
    if (hasCallbackAnchorTag(body)) return false;
    return true;
  }

  function appendCallbackAnchorToInput(input, chatId, options = {}) {
    if (!input) return { appended: false, text: '' };
    const beforeText = getInputText(input);
    if (!shouldAppendCallbackAnchor(beforeText, chatId, options)) {
      return { appended: false, text: beforeText };
    }
    const suffix = `\n[cb:${String(chatId).trim()}]`;
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      const nextValue = `${String(input.value || '').replace(/\s+$/, '')}${suffix}`;
      setNativeValue(input, nextValue);
      try {
        input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      } catch {}
      return { appended: true, text: getInputText(input) || nextValue };
    }
    try {
      input.focus?.();
      const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
      if (selection && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(input);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch {}
    try {
      document.execCommand?.('insertText', false, suffix);
    } catch {}
    if (!hasCallbackAnchorTag(getInputText(input))) {
      try {
        const node = document.createTextNode(suffix);
        input.appendChild(node);
      } catch {}
    }
    try {
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    } catch {}
    return { appended: hasCallbackAnchorTag(getInputText(input)), text: getInputText(input) };
  }

  function maybeAppendCallbackAnchor(input) {
    if (!input || processing || autoContinueProgrammaticSend) return '';
    if (!autoAppendChatAnchorEnabled) return getInputText(input);
    const chatId = extractCurrentChatIdFromUrl(typeof location !== 'undefined' ? location.href : '');
    if (!chatId) return getInputText(input);
    const res = appendCallbackAnchorToInput(input, chatId, { enabled: autoAppendChatAnchorEnabled });
    return res.text || getInputText(input);
  }

  function reportUserSubmit(promptText, explicitUrl = '') {
    try {
      if (typeof location === 'undefined' || location.hostname !== 'gemini.google.com') return;
      const targetUrl = String(explicitUrl || location.href || '');
      const normalized = normalizeTargetChatUrl(targetUrl);
      const preview = String(promptText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!normalized) {
        const submittedAt = Date.now();
        pendingNewChatSubmit = {
          promptPreview: preview,
          submittedAt,
          expiresAt: submittedAt + 15000
        };
        chrome.runtime.sendMessage({
          target: 'background',
          type: 'gemini-pending-new-chat-submit',
          url: targetUrl,
          title: document.title || '',
          submittedAt,
          promptPreview: preview
        }).catch(() => {});
        return;
      }
      pendingNewChatSubmit = null;
      const stamp = now();
      const fingerprint = `${normalized}::${preview}`;
      if (fingerprint === lastSubmitFingerprint && stamp - lastSubmitSentAt < 350) {
        return;
      }
      lastSubmitFingerprint = fingerprint;
      lastSubmitSentAt = stamp;
      const chatId = normalized.split('/app/')[1] || '';
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'gemini-user-submit',
        url: normalized,
        chatId,
        title: document.title || '',
        submittedAt: Date.now(),
        promptPreview: preview
      }).catch(() => {});
    } catch {
      // Submit telemetry is best effort.
    }
  }

  let sessionHintTimer = null;
  function reportSessionHint(immediate = false) {
    if (location.hostname !== 'gemini.google.com') return;
    const emit = () => {
      sessionHintTimer = null;
      if (location.hostname !== 'gemini.google.com') return;
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'gemini-session-hint',
        url: location.href,
        title: document.title || '',
        visible: document.visibilityState === 'visible',
        hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : false
      }).catch(() => {});
    };
    if (immediate) {
      if (sessionHintTimer) {
        clearTimeout(sessionHintTimer);
        sessionHintTimer = null;
      }
      emit();
      return;
    }
    if (sessionHintTimer) clearTimeout(sessionHintTimer);
    sessionHintTimer = setTimeout(emit, 120);
  }

  async function refreshBoundStateFromStorage() {
    try {
      const stored = await chrome.storage.local.get(['boundTabId', 'boundTabUrl', 'pendingCallbacks', 'busyGuardSettings', 'patrolStatus']);
      if (stored.pendingCallbacks) updatePendingCallbacks(stored.pendingCallbacks);
      patrolStatus = stored.patrolStatus || null;
      if (stored.busyGuardSettings) {
        currentGuardSettings = routeQueue?.normalizeBusyGuardSettings
          ? routeQueue.normalizeBusyGuardSettings(stored.busyGuardSettings)
          : stored.busyGuardSettings;
      }
      const boundId = stored.boundTabId;
      const boundUrl = String(stored.boundTabUrl || '');
      let ok = false;
      try {
        const response = await chrome.runtime.sendMessage({ target: 'background', type: 'bound-tab-info' });
        if (response?.ok && response.bound) {
          ok = true;
          boundTabUrl = String(response.tabUrl || boundUrl || '');
        }
      } catch {}
      if (!ok && boundId) {
        try {
          const self = await chrome.runtime.sendMessage({ target: 'background', type: 'am-i-bound' });
          if (self?.ok) {
            ok = Boolean(self.bound);
            boundTabUrl = String(self.tabUrl || boundUrl || '');
          }
        } catch {}
      }
      boundTabConfirmed = ok;
      bridgeStatusSummary = { ...bridgeStatusSummary, bound: ok };
      renderPendingIndicator();
      if (typeof renderBridgeStatusDot === 'function') renderBridgeStatusDot();
    } catch {}
  }

  function urlsReferToSameTab(a, b) {
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      if (ua.hostname !== ub.hostname) return false;
      const pa = ua.pathname.replace(/\/+$/, '') || '/';
      const pb = ub.pathname.replace(/\/+$/, '') || '/';
      if (pa !== '/' && (pa === pb || pb.startsWith(`${pa}/`))) return true;
      return (pa + ua.search + ua.hash) === (pb + ub.search + ub.hash);
    } catch {
      return false;
    }
  }

  function getEditingState(inputOverride = null) {
    const input = inputOverride || findInput();
    const active = document.activeElement;
    const focused = Boolean(input && active && (active === input || input.contains(active)));
    const hasDraft = hasBlockingDraftInput(input);
    return { focused, hasDraft };
  }

  function getBusyGuardState(settingsInput = null, inputOverride = null) {
    const effectiveSettings = settingsInput || currentGuardSettings;
    const guardSettings = routeQueue?.normalizeBusyGuardSettings
      ? routeQueue.normalizeBusyGuardSettings(effectiveSettings)
      : { blockOnEditing: true, blockOnGenerating: true, blockOnRecentActivity: true, recentActivityIdleMs: 20000 };
    const editing = getEditingState(inputOverride);
    const generating = isGenerating();
    const state = {
      editing,
      generating,
      lastActivityAt: lastUserActivityAt
    };
    const reasons = routeQueue?.getBusyReasons
      ? routeQueue.getBusyReasons(guardSettings, state, now())
      : [];
    return {
      settings: guardSettings,
      state,
      reasons,
      busy: reasons.length > 0,
      busyReason: reasons.join('；')
    };
  }

  function findSidebarChatLink(chatId, targetChatUrl = '') {
    const safeId = String(chatId || '').trim();
    if (!safeId) return null;
    const candidates = Array.from(document.querySelectorAll('a[href]'));
    const matched = [];
    for (const link of candidates) {
      if (!isVisible(link)) continue;
      try {
        const url = new URL(link.href, location.href);
        if (url.hostname !== 'gemini.google.com') continue;
        const path = url.pathname.replace(/\/+$/, '');
        const idMatch = /^\/(?:u\/\d+\/)?app\/([^/]+)$/i.exec(path);
        if (!idMatch) continue;
        let id = idMatch[1];
        try {
          id = decodeURIComponent(id);
        } catch {}
        if (id !== safeId) continue;
        const rect = link.getBoundingClientRect();
        const inSidebar = Boolean(link.closest('nav, [role="navigation"], side-navigation, .side-nav, aside, [class*="sidebar" i], [class*="side-nav" i]'))
          || rect.left < Math.min(360, window.innerWidth * 0.3);
        if (!inSidebar) continue;
        matched.push(link);
      } catch {
        // ignore malformed links
      }
    }
    if (matched.length === 0) return null;
    matched.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    return matched[0];
  }

  function clickSidebarChat(chatId, targetChatUrl = '') {
    const link = findSidebarChatLink(chatId, targetChatUrl);
    if (!link) return { ok: true, switched: false, reason: 'sidebar-link-not-found' };
    try {
      link.scrollIntoView?.({ block: 'nearest' });
    } catch {}
    link.click();
    return { ok: true, switched: true, method: 'sidebar-click' };
  }

  function collectAssistantMessageNodes() {
    return collectAssistantMessageSelection().nodes;
  }

  function isAssistantMessageCandidate(node) {
    return (
      isVisible(node)
      && !isAutoContinueBar(node)
      && !node.closest('rich-textarea, input, textarea, [contenteditable="true"]')
      && !node.closest(USER_TURN_SELECTOR)
      && !node.matches?.([
        '.model-thoughts',
        '[data-test-id="spark-thinking-steps"]',
        '[data-testid="spark-thinking-steps"]',
        '[data-testid*="thinking" i]',
        '[data-testid*="thought" i]'
      ].join(', '))
    );
  }

  function collectAssistantMessageSelection() {
    // Prefer the actual Gemini Web message-content node; each assistant turn
    // has one. Fall back progressively so older/newer DOM builds still work.
    const orderedSelectors = ASSISTANT_MESSAGE_SELECTORS;
    const isCandidate = isAssistantMessageCandidate;
    if (observerHelpers?.selectMessageNodes) {
      if (observerHelpers.selectMessageNodesWithMeta) {
        return observerHelpers.selectMessageNodesWithMeta(
          orderedSelectors,
          (selector) => document.querySelectorAll(selector),
          isCandidate
        );
      }
      return {
        nodes: observerHelpers.selectMessageNodes(
          orderedSelectors,
          (selector) => document.querySelectorAll(selector),
          isCandidate
        ),
        selector: ''
      };
    }
    for (const selector of orderedSelectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch {
        continue;
      }
      const visible = Array.from(nodes).filter(isCandidate);
      if (visible.length > 0) return { nodes: visible, selector };
    }
    return { nodes: [], selector: '' };
  }

  function getAssistantNodeDiagnostics() {
    const selection = collectAssistantMessageSelection();
    const nodes = selection.nodes || [];
    const latestNode = nodes[nodes.length - 1] || null;
    const probeSelectors = Array.from(new Set([
      ...ASSISTANT_MESSAGE_SELECTORS,
      'section[data-test-id="model-response"] [data-model-response-turn-id]',
      'section[data-test-id="model-response"]',
      'section[data-test-id="user-query"]',
      '[data-test-id="model-response"]',
      '[data-test-id="user-query"]',
      '[data-test-id="latest-turn-exchange"]',
      '[data-model-response-turn-id]',
      'model-response',
      'response-container',
      'message-content',
      'model-response-message-content',
      '.model-response-text',
      '.response-content',
      '[data-test-id="response-content"]',
      '.markdown'
    ]));
    const selectorCounts = observerHelpers?.countSelectorMatches
      ? observerHelpers.countSelectorMatches(
        probeSelectors,
        (selector) => document.querySelectorAll(selector),
        isAssistantMessageCandidate
      )
      : [];
    const chainSelectors = [
      'section[data-test-id="model-response"] [data-model-response-turn-id]',
      'section[data-test-id="model-response"]',
      '[data-test-id="model-response"]',
      'section[data-test-id="user-query"]',
      '[data-test-id="user-query"]',
      '[data-model-response-turn-id]',
      'model-response [id^="model-response-message-content"]',
      '[id^="model-response-message-content"]',
      'model-response message-content',
      'response-container message-content',
      'model-response .response-content',
      '[data-test-id="response-content"]',
      '.model-response-text',
      'model-response',
      'response-container',
      'message-content'
    ];
    const candidateChains = {};
    for (const selector of chainSelectors) {
      let visibleNodes = [];
      try {
        visibleNodes = Array.from(document.querySelectorAll(selector)).filter(isVisible);
      } catch {}
      const last = visibleNodes[visibleNodes.length - 1] || null;
      if (!last) continue;
      candidateChains[selector] = observerHelpers?.describeNodeChain
        ? observerHelpers.describeNodeChain(last, 8)
        : [];
    }
    const customElements = {};
    try {
      for (const el of document.querySelectorAll('*')) {
        const tag = String(el.tagName || '').toLowerCase();
        if (!tag.includes('-')) continue;
        customElements[tag] = (customElements[tag] || 0) + 1;
      }
    } catch {}
    const compactAttrs = (el, maxAttrs = 18) => {
      const attrs = {};
      try {
        for (const attr of Array.from(el.attributes || []).slice(0, maxAttrs)) {
          if (attr.name === 'style' || attr.name === 'jslog') continue;
          attrs[attr.name] = String(attr.value || '').slice(0, 160);
        }
      } catch {}
      return attrs;
    };
    const articleSamples = [];
    try {
      const articles = Array.from(document.querySelectorAll(
        'section[data-test-id="model-response"], section[data-test-id="user-query"], article, [role="article"], model-response, response-container, user-query, message-content'
      ));
      for (const el of articles) {
        if (!isVisible(el)) continue;
        const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        articleSamples.push({
          tag: String(el.tagName || '').toLowerCase(),
          attrs: compactAttrs(el),
          textLen: text.length,
          textHead: text.slice(0, 120),
          textTail: text.slice(-120),
          childTags: Array.from(el.children || [])
            .slice(0, 12)
            .map((child) => {
              const attrs = compactAttrs(child);
              const marker = String(
                attrs['data-inline-copy-host']
                || attrs['data-model-response-turn-id']
                || attrs['data-test-id']
                || attrs['data-testid']
                || attrs.role
                || attrs.id
                || ''
              ).slice(0, 100);
              return `${String(child.tagName || '').toLowerCase()}${marker ? `[${marker}]` : ''}`;
            }),
          buttons: Array.from(el.querySelectorAll('button, [role="button"]'))
            .slice(0, 10)
            .map((btn) => ({
              aria: btn.getAttribute('aria-label') || '',
              testId: btn.getAttribute('data-test-id') || '',
              text: String(btn.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
            }))
            .filter((item) => item.aria || item.testId || item.text)
        });
        if (articleSamples.length >= 28) break;
      }
    } catch {}
    let lastUserNode = null;
    try {
      lastUserNode = findLastUserMessageNode();
    } catch {}
    const latestAssistantNode = nodes[nodes.length - 1] || null;
    let composerDom = null;
    try {
      const inputEl = findInput();
      const matchedSend = findSendButton();
      const describeBtn = (b) => ({
        tag: String(b.tagName || '').toLowerCase(),
        id: String(b.id || ''),
        aria: String(b.getAttribute('aria-label') || ''),
        testId: String(b.getAttribute('data-test-id') || b.getAttribute('data-testid') || ''),
        title: String(b.getAttribute('title') || '').slice(0, 60),
        disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true'),
        text: String(b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
      });
      let composerButtons = [];
      let container = inputEl;
      for (let i = 0; i < 6 && container && container.parentElement; i += 1) {
        container = container.parentElement;
        const btns = Array.from(container.querySelectorAll('button, [role="button"]'))
          .filter((b) => isVisible(b) && !isExtensionOwnUiElement(b));
        if (btns.length >= 2) {
          composerButtons = btns.slice(0, 16).map(describeBtn);
          if (btns.length >= 4) break;
        }
      }
      composerDom = {
        visibilityState: typeof document !== 'undefined' ? (document.visibilityState || '') : '',
        hasFocus: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : false,
        matchedSendButton: matchedSend ? describeBtn(matchedSend) : null,
        composerButtons
      };
    } catch {}
    return {
      checkedAt: Date.now(),
      url: location.href,
      selector: selection.selector || '',
      matchedNodeCount: nodes.length,
      matchedTextCount: nodes.map((node) => getAssistantMessageText(node)).filter(Boolean).length,
      lastUserSelector: lastUserNode ? (lastUserNode.getAttribute?.('data-test-id') || lastUserNode.tagName?.toLowerCase() || '') : '',
      lastUserTextPreview: lastUserNode
        ? String(lastUserNode.innerText || lastUserNode.textContent || '').replace(/\s+/g, ' ').trim().slice(-120)
        : '',
      latestIsAfterLastUser: latestAssistantNode ? isLatestAssistantAfterLastUser(latestAssistantNode) : false,
      latestNodeChain: latestNode && observerHelpers?.describeNodeChain
        ? observerHelpers.describeNodeChain(latestNode, 8)
        : [],
      selectorCounts,
      candidateChains,
      composerDom,
      customElements: Object.fromEntries(Object.entries(customElements).slice(0, 80)),
      articleSamples
    };
  }

  function getAssistantMessageText(node) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll([
      'thinking-bubble',
      'thoughts',
      'thinking-overlay',
      'model-thoughts-body',
      '[data-testid="spark-thinking-steps"]',
      '[data-testid*="thinking" i]',
      '[data-testid*="thought" i]',
      '[data-testid="chat-response-action-bar"]',
      '[data-testid*="response-action" i]',
      'mat-expansion-panel[class*="thought" i]',
      '.thoughts-container',
      '.thinking-container',
      'model-thoughts',
      'message-thoughts',
      'thought',
      '[class*="thought" i]',
      '[class*="thinking" i]',
      '[class*="thinking-process" i]',
      '[data-test-id*="thought" i]',
      '[data-test-id*="thinking" i]',
      'button[aria-label*="思考" i]',
      'button[aria-label*="thinking" i]',
      'button[aria-label*="thought" i]',
      'details:not([open])',
      'button[aria-expanded="false"]',
      '[aria-label*="thought" i]',
      '[aria-label*="thinking" i]',
      '[aria-label*="思考" i]',
      'button',
      'script',
      'style',
      'rich-textarea'
    ].join(',')).forEach((child) => child.remove());
    return normalizeAutoText(clone.textContent || clone.innerText || '');
  }

  function collectAssistantMessages() {
    return collectAssistantMessageNodes()
      .map((node) => getAssistantMessageText(node))
      .filter(Boolean);
  }

  function getRecentAssistantMessages(limit = 2) {
    return collectAssistantMessages().slice(-Math.max(1, limit));
  }

  function getLatestAssistantText() {
    return collectAssistantMessages().slice(-1)[0] || '';
  }

  function getAssistantNodeKey(node) {
    if (!node) return '';
    if (assistantTurnTracker) return assistantTurnTracker.getNodeKey(node);
    const responseTurnId = node.getAttribute?.('data-model-response-turn-id') || '';
    if (responseTurnId) return responseTurnId;
    const testId = node.getAttribute?.('data-test-id') || '';
    if (testId === 'model-response') {
      const wrapperId = node.parentElement?.closest?.('[id]')?.id
        || node.parentElement?.parentElement?.id
        || '';
      if (wrapperId) return `${wrapperId}:model-response`;
    }
    if (node.id) return node.id;
    const attr = node.getAttribute?.('data-message-id')
      || node.getAttribute?.('data-turn-id')
      || node.getAttribute?.('data-test-id')
      || '';
    if (attr) return attr;
    if (node.parentElement && node.parentElement.id) return `${node.parentElement.id}:${node.tagName}`;
    return `${node.tagName || ''}:${node.className || ''}:${node.getBoundingClientRect?.().top ?? ''}:${node.getBoundingClientRect?.().height ?? ''}`;
  }

  function getAssistantParentTurnNode(node) {
    if (!node || typeof node.closest !== 'function') return node || null;
    const turn = node.closest(`${ASSISTANT_TURN_SELECTOR}, [data-turn-id], [data-message-id]`);
    return turn || node;
  }

  function isExtensionContextInvalidated() {
    try {
      return typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id;
    } catch {
      return true;
    }
  }

  function cleanupIfContextInvalidated() {
    if (!isExtensionContextInvalidated()) return false;
    try {
      window.__t3GeminiBridgeCleanup?.();
    } catch {}
    return true;
  }

  function getLightweightAssistantNodeSignature(node) {
    if (!node) return '';
    const raw = String(node.textContent || '');
    const len = raw.length;
    const head = raw.slice(0, 64);
    const tail = len > 64 ? raw.slice(-64) : '';
    return `${getAssistantNodeKey(node)}:${len}:${head}:${tail}`;
  }

  function createAssistantCollectionSignature() {
    const nodes = collectAssistantMessageNodes();
    if (nodes.length === 0) return '0';
    const latest = nodes[nodes.length - 1];
    return `${nodes.length}|${getLightweightAssistantNodeSignature(latest)}`;
  }

  function createAssistantObserverSignature() {
    return `${isGenerating() ? 'G' : 'I'}|${createAssistantCollectionSignature()}`;
  }

  function describeAutoContinueLast(last) {
    if (!last || !last.at) return { summary: '暂无自动续跑检测记录', isWarning: false };
    const action = String(last.action || '');
    const reason = String(last.reason || '');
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
      summary = reason === 'decision-question' ? '询问用户决策，未命中规则' : '未命中规则';
    } else if (action === 'no-assistant-node') {
      summary = '未找到助手消息节点';
      isWarning = true;
    } else if (action === 'queued') {
      summary = '自动续跑已排队';
    } else {
      summary = reason || action || '未命中规则';
    }
    return { summary, isWarning };
  }

  function normalizeAutoText(value) {
    if (rules?.normalizeText) return rules.normalizeText(value);
    return String(value ?? '').replace(/\s+/g, ' ').trim();
  }

  function createAssistantFingerprint(value) {
    if (rules?.createAssistantFingerprint) return rules.createAssistantFingerprint(value);
    return `${value.length}:${value.slice(0, 80)}`;
  }

  async function refreshAutoContinueContext() {
    try {
      const response = await chrome.runtime.sendMessage({ target: 'background', type: 'auto-continue-context' });
      if (response?.ok) {
        autoContinueConfig = {
          enabled: response.enabled !== false,
          maxStreak: Math.min(2000, Math.max(1, Number(response.maxStreak) || 2000)),
          bound: response.bound === true,
          streak: Number(response.streak) || 0
        };
      }
    } catch {
      // Keep previous config if SW is temporarily unavailable.
    }
    return autoContinueConfig;
  }

  async function getSettingsForMention() {
    try {
      const response = await chrome.runtime.sendMessage({ target: 'background', type: 'get-settings' });
      if (response?.ok && response.settings) return response.settings;
    } catch {
      // fall through to defaults
    }
    try {
      const stored = await chrome.storage.local.get(['autoMentionEnabled', 'autoMentionToolName']);
      const storedToolName = typeof stored.autoMentionToolName === 'string'
        ? stored.autoMentionToolName.trim()
        : '';
      return {
        autoMentionEnabled: stored.autoMentionEnabled !== false,
        autoMentionToolName: storedToolName || 'Local Windows Dev Mcp'
      };
    } catch {
      return { autoMentionEnabled: true, autoMentionToolName: 'Local Windows Dev Mcp' };
    }
  }

  function ensureAutoContinueBar() {
    if (autoContinueBar && autoContinueBar.isConnected) return autoContinueBar;
    const bar = document.createElement('div');
    bar.id = 't3-auto-continue-bar';
    bar.setAttribute('role', 'status');
    bar.style.cssText = [
      'position:fixed',
      'right:20px',
      'bottom:16px',
      'z-index:2147483646',
      'display:flex',
      'align-items:center',
      'gap:10px',
      'max-width:460px',
      'padding:8px 10px',
      'border-radius:8px',
      'background:#111827',
      'color:#f9fafb',
      'font:12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif',
      'box-shadow:0 4px 18px rgba(0,0,0,.3)'
    ].join(';');
    const text = document.createElement('span');
    text.className = 't3-ac-text';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.style.cssText = [
      'border:1px solid #4b5563',
      'background:#1f2937',
      'color:#f9fafb',
      'border-radius:5px',
      'padding:2px 8px',
      'font:inherit',
      'cursor:pointer'
    ].join(';');
    cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      cancelAutoContinue('用户点击取消');
    });
    bar.appendChild(text);
    bar.appendChild(cancel);
    (document.body || document.documentElement).appendChild(bar);
    autoContinueBar = bar;
    layoutCornerOverlays();
    return bar;
  }

  function setAutoContinueBarText(text) {
    const bar = ensureAutoContinueBar();
    const label = bar.querySelector('.t3-ac-text');
    if (label) label.textContent = text;
  }

  function removeAutoContinueBar() {
    if (autoContinueBar) {
      autoContinueBar.remove();
      autoContinueBar = null;
    }
  }

  function ensureSwitchBar() {
    if (switchBar && switchBar.isConnected) return switchBar;
    const bar = document.createElement('div');
    bar.id = 't3-switch-countdown-bar';
    bar.setAttribute('data-t3-own-ui', '1');
    bar.setAttribute('role', 'status');
    bar.style.cssText = [
      'position:fixed',
      'left:50%',
      'top:16px',
      'transform:translateX(-50%)',
      'z-index:2147483647',
      'display:flex',
      'align-items:center',
      'gap:10px',
      'max-width:560px',
      'padding:9px 12px',
      'border-radius:9px',
      'background:#0f172a',
      'color:#f8fafc',
      'font:13px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
      'box-shadow:0 6px 24px rgba(0,0,0,.35)'
    ].join(';');
    const text = document.createElement('span');
    text.className = 't3-switch-text';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 't3-switch-cancel';
    cancel.textContent = '取消';
    cancel.setAttribute('data-t3-own-ui', '1');
    cancel.style.cssText = [
      'border:1px solid #475569',
      'background:#1e293b',
      'color:#f8fafc',
      'border-radius:5px',
      'padding:3px 10px',
      'font:inherit',
      'cursor:pointer'
    ].join(';');
    bar.appendChild(text);
    bar.appendChild(cancel);
    (document.body || document.documentElement).appendChild(bar);
    switchBar = bar;
    layoutCornerOverlays();
    return bar;
  }

  function finishSwitchBar(result, silent = false) {
    if (activeSwitchCleanup) {
      const cleanup = activeSwitchCleanup;
      activeSwitchCleanup = null;
      try {
        cleanup();
      } catch {}
    }
    const resolve = activeSwitchResolve;
    activeSwitchResolve = null;
    if (switchBar) {
      switchBar.remove();
      switchBar = null;
    }
    if (!silent && result?.action === 'cancelled' && result.reason) {
      showToast(`已取消自动切页：${result.reason}`, 'warn');
    }
    if (resolve) resolve(result);
  }

  function cancelActiveSwitch(reason = '用户取消') {
    if (!activeSwitchResolve) return false;
    finishSwitchBar({ ok: true, action: 'cancelled', reason });
    return true;
  }

  function handlePendingActionClick(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest('[data-pending-action]');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const action = button.getAttribute('data-pending-action');
    if (action === 'toggle') {
      pendingIndicatorExpanded = !pendingIndicatorExpanded;
      renderPendingIndicator();
      return;
    }
    const id = button.getAttribute('data-pending-id') || '';
    if (!id) return;
    if (action === 'delete') {
      updatePendingCallbacks(pendingCallbacks.filter((item) => item.id !== id));
      chrome.runtime.sendMessage({ target: 'background', type: 'pending-delete', id }).catch(() => {});
      showToast('已删除待回调记录');
      return;
    }
    if (action === 'switch') {
      if (pendingSwitchOperation) {
        showToast('已有待回调正在处理，请稍候', 'warn');
        return;
      }
      pendingSwitchCancelled = false;
      const sourceId = id;
      button.disabled = true;
      button.textContent = '切换中…';
      if (pendingSwitchOperation) pendingSwitchOperation = null;
      const operation = chrome.runtime.sendMessage({
        target: 'background',
        type: 'pending-switch-now',
        id
      }).then((result) => {
        if (pendingSwitchCancelled) return;
        if (result?.ok) {
          showToast(result.action === 'sent' ? '已切换到目标会话并发送待回调' : '已切换到目标会话并填入待回调');
          chrome.runtime.sendMessage({ target: 'background', type: 'get-pending-callbacks' })
            .then((response) => {
              if (response?.ok) updatePendingCallbacks(response.pendingCallbacks || []);
            }).catch(() => {});
        } else {
          showToast(`切换发送失败：${result?.reason || '未知原因'}`, 'error');
        }
      }).catch((err) => {
        if (pendingSwitchCancelled) return;
        showToast(`切换发送失败：${err?.message || String(err)}`, 'error');
      }).finally(() => {
        if (pendingSwitchOperation === operation) {
          pendingSwitchOperation = null;
          renderPendingIndicator();
        }
      });
      pendingSwitchOperation = operation;
    }
  }

  function onPendingQuickAction(event) {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest?.(OWN_UI_SELECTOR)) return;
    const guard = getBusyGuardState();
    if (guard.reasons.some((reason) => reason.includes('草稿'))) {
      cancelActiveSwitch(guard.busyReason || '输入框正在编辑');
    } else if (guard.state.generating && currentGuardSettings?.blockOnGenerating !== false) {
      cancelActiveSwitch('Gemini 正在生成回复');
    }
  }

  function runSwitchCountdown(options = {}) {
    const countdownMs = Math.max(1000, Number(options.countdownMs) || 5000);
    const title = String(options.targetChatTitle || '目标会话');
    return new Promise((resolve) => {
      try {
        if (activeSwitchResolve) {
          finishSwitchBar({ ok: true, action: 'cancelled', reason: '被新的切页倒计时替换' }, true);
        }
        const bar = ensureSwitchBar();
        const text = bar.querySelector('.t3-switch-text');
        const cancel = bar.querySelector('.t3-switch-cancel');
        const deadline = now() + countdownMs;
        const previousInputText = getInputPendingText();
        const previousGenerating = isGenerating();
        let finished = false;
        const finish = (result) => {
          if (finished) return;
          finished = true;
          if (activeSwitchCleanup) {
            const cleanup = activeSwitchCleanup;
            activeSwitchCleanup = null;
            try {
              cleanup();
            } catch {}
          }
          try {
            finishSwitchBar(result);
          } catch {
            // Never let a DOM/UI cleanup error leave the background message unresolved.
            activeSwitchResolve = null;
          } finally {
            // The Promise resolver is the executor's `resolve`, NOT
            // activeSwitchResolve (which points back to `finish`). Without
            // this call the background sendMessage never settles and the
            // patrol lock stays held forever.
            resolve(result);
          }
        };
        activeSwitchResolve = finish;
        const tick = () => {
          if (finished) return;
          const remainingMs = Math.max(0, deadline - now());
          if (text) text.textContent = `${Math.ceil(remainingMs / 1000)}秒后自动切换到「${title}」并发送待回调`;
          let guard = null;
          try {
            guard = getBusyGuardState(options.settings || null);
          } catch {
            guard = null;
          }
          if (guard?.reasons?.some((reason) => (
            reason.includes('草稿') || reason.includes('生成')
          ))) {
            finish({ ok: true, action: 'cancelled', reason: guard.busyReason || '页面进入忙碌状态' });
            return;
          }
          if (remainingMs <= 0) {
            finish({ ok: true, action: 'completed' });
          }
        };
        const onCancel = (event) => {
          event.preventDefault();
          event.stopPropagation();
          cancelActiveSwitch('用户点击取消');
        };
        const onUserActivity = (event) => {
          if (finished) return;
          const target = event?.target;
          if (target instanceof Element && target.closest?.(OWN_UI_SELECTOR)) return;
          let latestInputText = '';
          try {
            latestInputText = getInputPendingText();
          } catch {
            latestInputText = '';
          }
          if (latestInputText.length > 0 && latestInputText !== previousInputText) {
            cancelActiveSwitch('输入框出现用户输入');
            return;
          }
          // An empty input gaining focus after SPA chat switch is normal and must
          // not cancel the countdown. Only cancel if the page actually started
          // generating or the user typed something into the composer.
          if (isGenerating() && !previousGenerating) {
            cancelActiveSwitch('页面进入忙碌状态');
            return;
          }
          if (event?.type === 'input') return;
          cancelActiveSwitch('用户产生键鼠交互');
        };
        const timer = setInterval(tick, 250);
        cancel.addEventListener('click', onCancel);
        document.addEventListener('input', onUserActivity, true);
        document.addEventListener('keydown', onUserActivity, true);
        document.addEventListener('mousedown', onUserActivity, true);
        document.addEventListener('wheel', onUserActivity, { capture: true, passive: true });
        activeSwitchCleanup = () => {
          clearInterval(timer);
          cancel.removeEventListener('click', onCancel);
          document.removeEventListener('input', onUserActivity, true);
          document.removeEventListener('keydown', onUserActivity, true);
          document.removeEventListener('mousedown', onUserActivity, true);
          document.removeEventListener('wheel', onUserActivity, { capture: true, passive: true });
        };
        tick();
      } catch (err) {
        resolve({ ok: false, action: 'failed', reason: err?.message || String(err) });
      }
    });
  }

  function renderPendingIndicator() {
    const count = pendingCallbacks.length;
    if (count === 0 || !boundTabConfirmed) {
      if (pendingIndicator) {
        pendingIndicator.remove();
        pendingIndicator = null;
      }
      if (pendingCooldownTick) {
        clearInterval(pendingCooldownTick);
        pendingCooldownTick = null;
      }
      pendingIndicatorExpanded = false;
      return;
    }
    if (!pendingIndicator || !pendingIndicator.isConnected) {
      const host = document.createElement('div');
      host.id = 't3-pending-indicator';
      host.setAttribute('data-t3-own-ui', '1');
      host.style.cssText = [
        'position:fixed',
        'right:16px',
        'bottom:16px',
        'z-index:2147483646',
        'max-width:480px',
        'padding:9px 12px',
        'border-radius:9px',
        'background:#111827',
        'border:1px solid #334155',
        'color:#f8fafc',
        'font:12px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
        'box-shadow:0 8px 28px rgba(0,0,0,.45)'
      ].join(';');
      (document.body || document.documentElement).appendChild(host);
      pendingIndicator = host;
    }
    const host = pendingIndicator;
    const cooldownNow = now();
    const first = pendingCallbacks[0] || {};
    const firstStatus = routeQueue?.pendingStatus
      ? routeQueue.pendingStatus(first, cooldownNow, location.href)
      : { label: (Number(first.cooldownUntil) || 0) > cooldownNow ? '冷却中' : '待切回' };
    const patrol = routeQueue?.describePatrolStatus
      ? routeQueue.describePatrolStatus(patrolStatus, pendingCallbacks, cooldownNow, { currentUrl: location.href })
      : null;
    const firstAmbiguous = first.blockedReason === 'ambiguous_source';
    const firstMissing = firstAmbiguous || first.blockedReason === 'missing_source_session' || (!first.targetChatUrl && first.threadId !== 'local-test');
    const targetTitle = firstAmbiguous
      ? '源会话不明确(已拦截防串台)'
      : (firstMissing
          ? '缺少源会话(已拦截防串台)'
          : (first.targetChatTitle || first.targetChatId || first.targetChatUrl || '目标会话'));
    const patrolLabel = patrol?.label || '';
    const phaseLabel = patrol?.phase ? {
      checking: '检查空闲',
      'waiting-busy': '等待空闲',
      blocked: '受阻等待',
      cooldown: '冷却中',
      countdown: '切页倒计时',
      switching: '正在切页',
      delivering: '正在发送',
      sent: '已发送',
      failed: '失败',
      idle: '空闲'
    }[patrol.phase] || patrol.phase : '';
    const expandedRows = pendingIndicatorExpanded
      ? pendingCallbacks.map((item) => {
          const status = routeQueue?.pendingStatus
            ? routeQueue.pendingStatus(item, cooldownNow, location.href)
            : { label: '就绪' };
          const isAmbiguous = item.blockedReason === 'ambiguous_source';
          const isMissing = isAmbiguous || item.blockedReason === 'missing_source_session' || (!item.targetChatUrl && item.threadId !== 'local-test');
          const targetName = isAmbiguous
            ? '源会话不明确'
            : (isMissing
                ? '缺少源会话'
                : (item.targetChatTitle || item.targetChatId || item.targetChatUrl || '未知会话'));
          const switchBtn = isMissing
            ? ''
            : `<button type="button" data-pending-action="switch" data-pending-id="${escapeHtmlAttr(item.id)}" style="border:1px solid #2563eb;background:#1d4ed8;color:#fff;border-radius:4px;padding:2px 6px;font:inherit;cursor:pointer">切过去发</button>`;
          return `
            <div style="display:flex;align-items:center;gap:6px;margin-top:5px;border-top:1px solid #334155;padding-top:5px">
              <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtmlAttr(item.title || '')}">${escapeHtmlText(item.title || item.threadId)}</span>
              <span style="color:#93c5fd;font-size:11px;flex:none;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtmlAttr(targetName)}">→ ${escapeHtmlText(targetName)}</span>
              <span style="color:#94a3b8;font-size:11px;flex:none">${escapeHtmlText(status.label)}</span>
              ${switchBtn}
              <button type="button" data-pending-action="delete" data-pending-id="${escapeHtmlAttr(item.id)}" style="border:1px solid #7f1d1d;background:#1f2937;color:#fca5a5;border-radius:4px;padding:2px 6px;font:inherit;cursor:pointer">删除</button>
            </div>`;
        }).join('')
      : '';
    const firstSwitchBtn = firstMissing
      ? `<button type="button" data-pending-action="delete" data-pending-id="${escapeHtmlAttr(first.id || '')}" style="border:1px solid #7f1d1d;background:#1f2937;color:#fca5a5;border-radius:4px;padding:2px 7px;font:inherit;cursor:pointer;flex:none">删除拦截项</button>`
      : `<button type="button" data-pending-action="switch" data-pending-id="${escapeHtmlAttr(first.id || '')}" style="border:1px solid #2563eb;background:#1d4ed8;color:#fff;border-radius:4px;padding:2px 7px;font:inherit;cursor:pointer;flex:none">立即切过去发</button>`;
    host.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px">
        <button type="button" data-pending-action="toggle" style="border:0;background:transparent;color:#f8fafc;font:600 12px/1.5 system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;cursor:pointer;padding:0">待回调 ${count} 条 ${pendingIndicatorExpanded ? '▾' : '▸'}</button>
        <span style="color:#93c5fd;font-size:11px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">目标：${escapeHtmlText(targetTitle)}</span>
        <span style="color:#cbd5e1;font-size:11px;flex:none">${escapeHtmlText(firstStatus.label)}</span>
        ${firstSwitchBtn}
      </div>
      <div data-t3-patrol-line="1" style="display:flex;align-items:center;gap:6px;margin-top:5px;padding-top:5px;border-top:1px solid #334155;color:#fcd34d;font-size:11px">
        <span style="flex:none;color:#93c5fd">${escapeHtmlText(phaseLabel)}</span>
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtmlAttr(patrolLabel)}">${escapeHtmlText(patrolLabel)}</span>
      </div>
      ${expandedRows}
    `;
    if (!pendingCooldownTick) {
      pendingCooldownTick = setInterval(() => {
        if (pendingCallbacks.length > 0 && boundTabConfirmed) renderPendingIndicator();
      }, 300);
    }
    layoutCornerOverlays();
  }

  function isDarkTheme() {
    try {
      const rootEl = document.documentElement;
      const bodyEl = document.body;
      if (rootEl?.classList?.contains('dark-theme') || bodyEl?.classList?.contains('dark-theme')) return true;
      if (rootEl?.getAttribute?.('data-theme') === 'dark' || bodyEl?.getAttribute?.('data-theme') === 'dark') return true;
      const bg = typeof getComputedStyle === 'function' && bodyEl
        ? String(getComputedStyle(bodyEl).backgroundColor || '')
        : '';
      const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(bg);
      if (rgbMatch && (rgbMatch[4] === undefined || Number(rgbMatch[4]) > 0.1)) {
        const lum = (0.2126 * Number(rgbMatch[1]) + 0.7152 * Number(rgbMatch[2]) + 0.0722 * Number(rgbMatch[3])) / 255;
        return lum < 0.45;
      }
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return Boolean(window.matchMedia('(prefers-color-scheme: dark)')?.matches);
      }
    } catch {}
    return true;
  }

  function applyQuickContinueButtonTheme(btn) {
    if (!btn) return;
    const dark = isDarkTheme();
    btn.style.background = dark ? 'rgba(30, 41, 59, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    btn.style.color = dark ? '#f8fafc' : '#0f172a';
    btn.style.borderColor = dark ? 'rgba(148, 163, 184, 0.35)' : 'rgba(148, 163, 184, 0.48)';
    btn.style.boxShadow = dark ? '0 4px 14px rgba(0, 0, 0, 0.38)' : '0 4px 14px rgba(15, 23, 42, 0.14)';
  }

  function setButtonFeedback(kind, label, resetAfterMs = 0) {
    const isAppend = kind === 'append';
    const timer = isAppend ? appendContinueFeedbackTimer : quickContinueFeedbackTimer;
    if (timer) clearTimeout(timer);
    if (isAppend) appendContinueFeedbackTimer = null;
    else quickContinueFeedbackTimer = null;
    const btn = isAppend ? appendContinueBtn : quickContinueBtn;
    if (!btn) return;
    btn.textContent = label;
    if (resetAfterMs > 0) {
      const nextTimer = setTimeout(() => {
        if (isAppend) {
          appendContinueFeedbackTimer = null;
          if (appendContinueBtn && !appendContinueInFlight) appendContinueBtn.textContent = '追加续跑';
        } else {
          quickContinueFeedbackTimer = null;
          if (quickContinueBtn && !quickContinueInFlight) quickContinueBtn.textContent = '快速续跑';
        }
      }, resetAfterMs);
      if (isAppend) appendContinueFeedbackTimer = nextTimer;
      else quickContinueFeedbackTimer = nextTimer;
    }
  }

  function setQuickContinueButtonFeedback(label, resetAfterMs = 0) {
    setButtonFeedback('quick', label, resetAfterMs);
  }

  function setAppendContinueButtonFeedback(label, resetAfterMs = 0) {
    setButtonFeedback('append', label, resetAfterMs);
  }

  function styleQuickActionButton(btn, title) {
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('data-t3-own-ui', '1');
    btn.style.cssText = [
      'padding:6px 11px',
      'border-radius:999px',
      'border:1px solid rgba(148,163,184,0.35)',
      'font:500 12px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
      'cursor:pointer',
      'user-select:none',
      'backdrop-filter:blur(8px)',
      'transition:opacity .15s ease,transform .12s ease,background-color .15s ease'
    ].join(';');
    applyQuickContinueButtonTheme(btn);
  }

  async function appendTextToInput(el, payloadText) {
    const appendBody = String(payloadText ?? '').trim();
    if (!el || !appendBody) return { ok: false, reason: '未找到 Gemini 输入框' };
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const rawCurrent = String(el.value || '');
      const needsSpace = rawCurrent.trim().length > 0 && !/\s$/.test(rawCurrent);
      const toAppend = needsSpace ? ` ${appendBody}` : appendBody;
      const nextValue = `${rawCurrent}${toAppend}`;
      setNativeValue(el, nextValue);
      dispatchInputEvents(el, toAppend, 'insertText');
      return { ok: true, text: getInputText(el) || nextValue };
    }
    const beforeText = getInputText(el);
    const rawVisible = String(
      (typeof el.innerText === 'string' && el.innerText)
        ? el.innerText
        : (el.textContent || '')
    ).replace(/[\uFEFF\u200B-\u200F\u2060-\u206F]/g, '');
    const needsSpace = beforeText.length > 0 && !/\s$/.test(rawVisible);
    const toAppend = needsSpace ? ` ${appendBody}` : appendBody;
    try {
      el.focus?.();
      const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
      if (selection && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch {}
    let execInserted = false;
    try {
      execInserted = Boolean(document.execCommand?.('insertText', false, toAppend));
    } catch {
      execInserted = false;
    }
    const beforeComparable = normalizeInputComparable(beforeText);
    for (const waitMs of [0, 25, 50]) {
      if (normalizeInputComparable(getInputText(el)).length > beforeComparable.length) break;
      if (waitMs > 0) await sleep(waitMs);
    }
    const afterExecComparable = normalizeInputComparable(getInputText(el));
    if (afterExecComparable.length <= beforeComparable.length) {
      if (typeof el.appendChild === 'function' && typeof document.createTextNode === 'function') {
        try {
          el.appendChild(document.createTextNode(toAppend));
        } catch {
          el.textContent = `${beforeText}${toAppend}`;
        }
      } else {
        el.textContent = `${beforeText}${toAppend}`;
      }
      dispatchInputEvents(el, toAppend, 'insertText');
      await sleep(20);
    } else if (execInserted) {
      dispatchInputEvents(el, '', 'insertText');
    } else {
      dispatchInputEvents(el, '', 'insertText');
    }
    try {
      const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
      if (selection && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch {}
    return { ok: true, text: getInputText(el) };
  }

  async function triggerAppendContinue() {
    if (appendContinueInFlight) {
      return { ok: false, action: 'in-flight', reason: '正在追加中' };
    }
    ensureQuickContinueButton();
    appendContinueInFlight = true;
    if (appendContinueBtn) {
      appendContinueBtn.disabled = true;
      appendContinueBtn.style.opacity = '0.68';
      appendContinueBtn.style.cursor = 'wait';
    }
    setAppendContinueButtonFeedback('追加中…');
    try {
      if (typeof location !== 'undefined' && location.hostname && location.hostname !== 'gemini.google.com') {
        showToast('追加续跑失败：当前页面不是 Gemini 会话页', 'warn');
        setAppendContinueButtonFeedback('追加失败', 2000);
        return { ok: false, action: 'url_mismatch', reason: '当前页面不是 Gemini 会话页' };
      }
      const input = findInput();
      if (!input) {
        showToast('追加续跑失败：未找到 Gemini 输入框', 'warn');
        setAppendContinueButtonFeedback('追加失败', 2000);
        return { ok: false, action: 'no-input', reason: '未找到 Gemini 输入框' };
      }
      const settings = await getSettingsForMention();
      const rawMentionName = String(settings?.autoMentionToolName || '').trim();
      const mentionName = rawMentionName || 'Local Windows Dev Mcp';
      const appendPayload = withMentionPrefix(mentionName, '继续');
      const res = await appendTextToInput(input, appendPayload);
      if (!res?.ok) {
        showToast(`追加续跑失败：${res?.reason || '写入失败'}`, 'warn');
        setAppendContinueButtonFeedback('追加失败', 2000);
        return { ok: false, action: 'failed', reason: res?.reason || '写入失败' };
      }
      setAppendContinueButtonFeedback('已追加', 1500);
      showToast(`已追加「${appendPayload}」（未发送）`);
      return { ok: true, action: 'appended', text: res.text || appendPayload, payload: appendPayload };
    } catch (err) {
      const reason = err?.message || String(err);
      showToast(`追加续跑失败：${reason}`, 'error');
      setAppendContinueButtonFeedback('追加失败', 2000);
      return { ok: false, action: 'failed', reason };
    } finally {
      appendContinueInFlight = false;
      if (appendContinueBtn) {
        appendContinueBtn.disabled = false;
        appendContinueBtn.style.opacity = '1';
        appendContinueBtn.style.cursor = 'pointer';
      }
    }
  }

  async function triggerQuickContinue() {
    if (quickContinueInFlight) {
      return { ok: false, action: 'in-flight', reason: '正在发送中' };
    }
    const btn = ensureQuickContinueButton();
    quickContinueInFlight = true;
    if (btn) {
      btn.disabled = true;
      btn.style.opacity = '0.68';
      btn.style.cursor = 'wait';
    }
    setQuickContinueButtonFeedback('发送中…');
    cancelAutoContinue();
    const item = {
      callbackId: `quick-continue-${now()}`,
      callbackText: '继续',
      mode: 'full',
      autoSendAllowed: true,
      event: {},
      manual: false,
      quickContinue: true,
      targetChatUrl: normalizeTargetChatUrl(typeof location !== 'undefined' ? location.href : ''),
      autoContinue: { scenario: 'manual-quick', scenarioLabel: '快速续跑' }
    };
    try {
      const result = await processItem(item);
      if (result?.action === 'sent') {
        clearAutoContinueStreakOnManualSend();
        setQuickContinueButtonFeedback('已发送', 1800);
      } else if (result?.action === 'filled') {
        setQuickContinueButtonFeedback('已填入', 1800);
      } else {
        showToast(`快速续跑未发送：${result?.reason || '请稍后重试'}`, 'warn');
        setQuickContinueButtonFeedback('发送失败', 2000);
      }
      return result;
    } catch (err) {
      const reason = err?.message || String(err);
      showToast(`快速续跑失败：${reason}`, 'error');
      setQuickContinueButtonFeedback('发送失败', 2000);
      return { ok: false, action: 'failed', reason };
    } finally {
      quickContinueInFlight = false;
      if (quickContinueBtn) {
        quickContinueBtn.disabled = false;
        quickContinueBtn.style.opacity = '1';
        quickContinueBtn.style.cursor = 'pointer';
      }
    }
  }

  function formatBridgeStatusView(summary, currentUrl = '') {
    const safeSummary = summary && typeof summary === 'object' ? summary : {};
    const sse = safeSummary.sseStatus && typeof safeSummary.sseStatus === 'object'
      ? safeSummary.sseStatus
      : { state: 'disconnected', message: '未连接' };
    const state = String(sse.state || 'disconnected');
    let dotColor = '#ef4444';
    let sseLabel = '未连接';
    if (state === 'connected') {
      dotColor = '#22c55e';
      sseLabel = '已连接';
    } else if (state === 'connecting' || state === 'reconnecting') {
      dotColor = '#f59e0b';
      sseLabel = state === 'reconnecting' ? '重连中' : '连接中';
    }
    const chatId = extractCurrentChatIdFromUrl(currentUrl || (typeof location !== 'undefined' ? location.href : ''))
      || String(safeSummary.currentChatId || '');
    const bound = Boolean(safeSummary.bound || boundTabConfirmed);
    const chatLine = chatId
      ? `会话：${chatId}（${bound ? '已绑定' : '活跃同步'}）`
      : `会话：未进入具体对话（${bound ? '标签已绑定' : '未绑定'}）`;
    const runningCount = Math.max(0, Number(safeSummary.runningTasksCount) || 0);
    const pendingCount = Math.max(0, Number(safeSummary.pendingCount ?? pendingCallbacks.length) || 0);
    const geminiWebRunning = Math.max(0, Number(safeSummary.geminiWebRunning ?? safeSummary.runningTasksDetail?.geminiWebRunning) || 0);
    const geminiWebQueued = Math.max(0, Number(safeSummary.geminiWebQueued ?? safeSummary.runningTasksDetail?.geminiWebQueued) || 0);
    const taskLine = pendingCount > 0
      ? `后台任务：${runningCount} 运行中 · 待回调 ${pendingCount}`
      : `后台任务：${runningCount} 运行中`;
    const reverseLine = `反向派单：${geminiWebRunning} 运行中 · ${geminiWebQueued} 排队`;
    const sseLine = `SSE：${sseLabel}`;
    const ariaLabel = `${sseLine} | ${chatLine} | ${taskLine} | ${reverseLine}`;
    return { dotColor, sseLine, chatLine, taskLine, reverseLine, ariaLabel, state, runningCount, pendingCount, geminiWebRunning, geminiWebQueued, chatId, bound };
  }

  function applyBridgeStatusTheme() {
    if (!bridgeStatusDot || !bridgeStatusTooltip) return;
    const dark = isDarkTheme();
    bridgeStatusDot.style.background = dark ? 'rgba(30, 41, 59, 0.92)' : 'rgba(255, 255, 255, 0.94)';
    bridgeStatusDot.style.borderColor = dark ? 'rgba(148, 163, 184, 0.35)' : 'rgba(148, 163, 184, 0.48)';
    bridgeStatusDot.style.boxShadow = dark ? '0 4px 14px rgba(0, 0, 0, 0.38)' : '0 4px 14px rgba(15, 23, 42, 0.14)';
    bridgeStatusTooltip.style.background = dark ? 'rgba(15, 23, 42, 0.96)' : 'rgba(255, 255, 255, 0.98)';
    bridgeStatusTooltip.style.color = dark ? '#f8fafc' : '#0f172a';
    bridgeStatusTooltip.style.borderColor = dark ? 'rgba(148, 163, 184, 0.32)' : 'rgba(148, 163, 184, 0.45)';
    bridgeStatusTooltip.style.boxShadow = dark ? '0 8px 24px rgba(0, 0, 0, 0.48)' : '0 8px 24px rgba(15, 23, 42, 0.16)';
  }

  function renderBridgeStatusDot() {
    if (!bridgeStatusDot || !bridgeStatusTooltip) return;
    applyBridgeStatusTheme();
    const view = formatBridgeStatusView(bridgeStatusSummary, typeof location !== 'undefined' ? location.href : '');
    const innerDot = bridgeStatusDot.querySelector?.('[data-t3-status-core="1"]') || bridgeStatusDot.firstChild;
    if (innerDot && innerDot.style) {
      innerDot.style.background = view.dotColor;
      innerDot.style.boxShadow = view.runningCount > 0
        ? `0 0 0 2px rgba(59, 130, 246, 0.45), 0 0 6px ${view.dotColor}`
        : `0 0 5px ${view.dotColor}`;
    }
    bridgeStatusDot.setAttribute('aria-label', view.ariaLabel);
    bridgeStatusDot.title = view.ariaLabel;
    bridgeStatusTooltip.textContent = `${view.sseLine}\n${view.chatLine}\n${view.taskLine}\n${view.reverseLine}`;
    if (typeof renderBridgePanel === 'function') renderBridgePanel();
  }

  function refreshBridgeStatusFromBackground() {
    try {
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'get-bridge-status-summary',
        url: typeof location !== 'undefined' ? location.href : ''
      })
        .then((response) => {
          if (response?.ok && response.summary) {
            bridgeStatusSummary = { ...bridgeStatusSummary, ...response.summary };
            renderBridgeStatusDot();
          }
        })
        .catch(() => {});
    } catch {}
  }

  function ensureBridgeStatusDot(group) {
    if (!group) return null;
    const existingWrap = (typeof document.getElementById === 'function' ? document.getElementById(BRIDGE_STATUS_WRAP_ID) : null)
      || (bridgeStatusWrap && bridgeStatusWrap.isConnected ? bridgeStatusWrap : null);
    let wrap = existingWrap;
    let dotBtn = (typeof document.getElementById === 'function' ? document.getElementById(BRIDGE_STATUS_DOT_ID) : null)
      || (bridgeStatusDot && bridgeStatusDot.isConnected ? bridgeStatusDot : null);
    let tooltip = (typeof document.getElementById === 'function' ? document.getElementById(BRIDGE_STATUS_TOOLTIP_ID) : null)
      || (bridgeStatusTooltip && bridgeStatusTooltip.isConnected ? bridgeStatusTooltip : null);

    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = BRIDGE_STATUS_WRAP_ID;
      wrap.setAttribute('data-t3-own-ui', '1');
      wrap.style.cssText = 'position:relative;display:inline-flex;align-items:center';
    }
    if (!dotBtn) {
      dotBtn = document.createElement('button');
      dotBtn.id = BRIDGE_STATUS_DOT_ID;
      dotBtn.type = 'button';
      dotBtn.setAttribute('data-t3-own-ui', '1');
      dotBtn.style.cssText = [
        'width:22px',
        'height:22px',
        'padding:0',
        'border-radius:999px',
        'border:1px solid rgba(148,163,184,0.35)',
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'cursor:default',
        'user-select:none',
        'backdrop-filter:blur(8px)',
        'transition:background-color .15s ease,border-color .15s ease'
      ].join(';');
      const core = document.createElement('span');
      core.setAttribute('data-t3-status-core', '1');
      core.style.cssText = 'width:8px;height:8px;border-radius:999px;display:block;background:#ef4444';
      dotBtn.appendChild(core);
      const positionTooltip = () => {
        if (!bridgeStatusTooltip || !bridgeStatusDot) return;
        const panelHost = typeof bridgePanelEl !== 'undefined' ? bridgePanelEl : null;
        const panelShown = typeof bridgePanelVisible === 'undefined' || bridgePanelVisible !== false;
        const docked = Boolean(panelHost && panelHost.isConnected && panelShown && bridgeStatusWrap?.parentElement === panelHost);
        if (!docked) {
          bridgeStatusTooltip.style.top = 'auto';
          bridgeStatusTooltip.style.bottom = 'calc(100% + 8px)';
          bridgeStatusTooltip.style.left = 'auto';
          bridgeStatusTooltip.style.right = '0';
          return;
        }
        const rect = bridgeStatusDot.getBoundingClientRect?.();
        const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
        const nearBottom = rect && (vh - rect.bottom < 130);
        const nearRight = rect && (vw - rect.left < 240);
        if (nearBottom) {
          bridgeStatusTooltip.style.top = 'auto';
          bridgeStatusTooltip.style.bottom = 'calc(100% + 8px)';
        } else {
          bridgeStatusTooltip.style.bottom = 'auto';
          bridgeStatusTooltip.style.top = 'calc(100% + 8px)';
        }
        if (nearRight) {
          bridgeStatusTooltip.style.left = 'auto';
          bridgeStatusTooltip.style.right = '0';
        } else {
          bridgeStatusTooltip.style.right = 'auto';
          bridgeStatusTooltip.style.left = '0';
        }
      };
      const showTip = () => {
        positionTooltip();
        if (bridgeStatusTooltip) bridgeStatusTooltip.style.display = 'block';
        refreshBridgeStatusFromBackground();
      };
      const hideTip = () => {
        if (bridgeStatusTooltip) bridgeStatusTooltip.style.display = 'none';
      };
      dotBtn.addEventListener('mouseenter', showTip);
      dotBtn.addEventListener('mouseleave', hideTip);
      dotBtn.addEventListener('focus', showTip);
      dotBtn.addEventListener('blur', hideTip);
      dotBtn.addEventListener('click', (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        refreshBridgeStatusFromBackground();
      });
    }
    if (!tooltip) {
      tooltip = document.createElement('div');
      tooltip.id = BRIDGE_STATUS_TOOLTIP_ID;
      tooltip.setAttribute('data-t3-own-ui', '1');
      tooltip.setAttribute('role', 'tooltip');
      tooltip.style.cssText = [
        'display:none',
        'position:absolute',
        'right:0',
        'bottom:calc(100% + 8px)',
        'min-width:210px',
        'max-width:300px',
        'padding:7px 10px',
        'border-radius:8px',
        'border:1px solid rgba(148,163,184,0.32)',
        'font:11px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
        'white-space:pre-line',
        'pointer-events:none',
        'z-index:2147483646'
      ].join(';');
      tooltip.style.display = 'none';
    }
    if (dotBtn.parentElement !== wrap) wrap.appendChild?.(dotBtn);
    if (tooltip.parentElement !== wrap) wrap.appendChild?.(tooltip);
    if (wrap.parentElement !== group) {
      if (typeof group.insertBefore === 'function' && group.firstChild) {
        group.insertBefore(wrap, group.firstChild);
      } else {
        group.appendChild?.(wrap);
      }
    }
    bridgeStatusWrap = wrap;
    bridgeStatusDot = dotBtn;
    bridgeStatusTooltip = tooltip;
    renderBridgeStatusDot();
    return dotBtn;
  }

  function removeBridgeStatusDot() {
    try {
      if (typeof document.querySelectorAll === 'function') {
        for (const id of [BRIDGE_STATUS_WRAP_ID, BRIDGE_STATUS_DOT_ID, BRIDGE_STATUS_TOOLTIP_ID]) {
          for (const node of Array.from(document.querySelectorAll(`#${id}`) || [])) {
            node?.remove?.();
          }
        }
      }
    } catch {}
    for (const ref of [bridgeStatusTooltip, bridgeStatusDot, bridgeStatusWrap]) {
      if (ref) {
        try { ref.remove?.(); } catch {}
      }
    }
    bridgeStatusWrap = null;
    bridgeStatusDot = null;
    bridgeStatusTooltip = null;
  }

  function flushPendingPanelSettings() {
    if (persistPanelTimer) {
      clearTimeout(persistPanelTimer);
      persistPanelTimer = null;
    }
    if (!pendingPanelSettingsPatch) return;
    const patch = pendingPanelSettingsPatch;
    pendingPanelSettingsPatch = null;
    try {
      chrome.storage?.local?.set?.(patch).catch?.(() => {});
    } catch {}
  }

  function persistPanelSetting(patch, { debounceMs = 0 } = {}) {
    if (!patch || typeof patch !== 'object') return;
    if (debounceMs > 0) {
      pendingPanelSettingsPatch = { ...(pendingPanelSettingsPatch || {}), ...patch };
      if (persistPanelTimer) clearTimeout(persistPanelTimer);
      persistPanelTimer = setTimeout(() => {
        flushPendingPanelSettings();
      }, debounceMs);
      return;
    }
    if (pendingPanelSettingsPatch) {
      patch = { ...pendingPanelSettingsPatch, ...patch };
      pendingPanelSettingsPatch = null;
      if (persistPanelTimer) {
        clearTimeout(persistPanelTimer);
        persistPanelTimer = null;
      }
    }
    try {
      chrome.storage?.local?.set?.(patch).catch?.(() => {});
    } catch {}
  }

  function removeBridgePanel() {
    flushPendingPanelSettings();
    if (panelRefreshResetTimer) {
      clearTimeout(panelRefreshResetTimer);
      panelRefreshResetTimer = null;
    }
    if (bridgePanelViewInstance) {
      try { bridgePanelViewInstance.destroy(); } catch {}
      bridgePanelViewInstance = null;
    }
    try {
      if (typeof document.querySelectorAll === 'function') {
        for (const node of Array.from(document.querySelectorAll(`#${BRIDGE_PANEL_ID}`) || [])) {
          node?.remove?.();
        }
      }
    } catch {}
    if (bridgePanelEl) {
      try { bridgePanelEl.remove?.(); } catch {}
    }
    bridgePanelEl = null;
    bridgePanelRefreshBtn = null;
  }

  function applyBridgePanelPosition() {
    if (!bridgePanelEl || !floatingPanelCore) return;
    if (bridgePanelVisible === false) return;
    if (bridgePanelPosition && typeof bridgePanelPosition.left === 'number' && typeof bridgePanelPosition.top === 'number') {
      const rect = bridgePanelEl.getBoundingClientRect?.() || { width: 0, height: 40 };
      const targetWidth = bridgePanelCollapsed
        ? Math.max(196, Math.min(260, rect.width || 196))
        : Math.max(304, rect.width || 304);
      const targetHeight = bridgePanelCollapsed
        ? Math.max(36, rect.height || 38)
        : Math.max(220, rect.height || 320);
      const clamped = floatingPanelCore.clampPanelPosition(
        bridgePanelPosition.left,
        bridgePanelPosition.top,
        targetWidth,
        targetHeight,
        window.innerWidth || 1280,
        window.innerHeight || 800
      );
      bridgePanelEl.style.left = `${clamped.left}px`;
      bridgePanelEl.style.top = `${clamped.top}px`;
      bridgePanelEl.style.right = 'auto';
      bridgePanelEl.style.bottom = 'auto';
    } else {
      bridgePanelEl.style.left = 'auto';
      bridgePanelEl.style.right = `${floatingPanelCore.DEFAULT_PANEL_RIGHT ?? 16}px`;
      bridgePanelEl.style.top = `${floatingPanelCore.DEFAULT_PANEL_TOP ?? 84}px`;
      bridgePanelEl.style.bottom = 'auto';
    }
  }

  function undockPanelChildrenToCorner() {
    const body = document.body || document.documentElement;
    if (quickContinueGroup) {
      quickContinueGroup.removeAttribute?.('slot');
      quickContinueGroup.style.position = 'fixed';
      quickContinueGroup.style.right = '16px';
      quickContinueGroup.style.bottom = '16px';
      quickContinueGroup.style.top = 'auto';
      quickContinueGroup.style.zIndex = '2147483645';
      if (body && quickContinueGroup.parentElement !== body) {
        body.appendChild?.(quickContinueGroup);
      }
      if (bridgeStatusWrap) {
        bridgeStatusWrap.removeAttribute?.('slot');
        if (bridgeStatusWrap.parentElement !== quickContinueGroup) {
          if (typeof quickContinueGroup.insertBefore === 'function' && quickContinueGroup.firstChild) {
            quickContinueGroup.insertBefore(bridgeStatusWrap, quickContinueGroup.firstChild);
          } else {
            quickContinueGroup.appendChild?.(bridgeStatusWrap);
          }
        }
      }
    }
    if (bridgeStatusTooltip) {
      bridgeStatusTooltip.style.top = 'auto';
      bridgeStatusTooltip.style.bottom = 'calc(100% + 8px)';
      bridgeStatusTooltip.style.left = 'auto';
      bridgeStatusTooltip.style.right = '0';
    }
    layoutCornerOverlays();
  }

  function syncBridgePanelVisibility() {
    if (!floatingPanelCore) return;
    if (bridgePanelVisible === false) {
      if (bridgePanelEl) bridgePanelEl.style.display = 'none';
      undockPanelChildrenToCorner();
      return;
    }
    if (quickContinueGroup && typeof ensureBridgePanel === 'function') {
      ensureBridgePanel(quickContinueGroup);
    } else if (typeof renderBridgePanel === 'function') {
      renderBridgePanel();
    }
  }

  function renderBridgePanel() {
    if (!bridgePanelViewInstance || !bridgePanelEl || !floatingPanelCore) return;
    const dark = isDarkTheme();
    const view = formatBridgeStatusView(bridgeStatusSummary, typeof location !== 'undefined' ? location.href : '');
    const channel = floatingPanelCore.describeSseChannelState
      ? floatingPanelCore.describeSseChannelState(bridgeStatusSummary?.sseStatus)
      : {
          state: view.state || 'disconnected',
          label: view.state === 'connected' ? '已连接' : (view.state === 'reconnecting' ? '重连中' : (view.state === 'connecting' ? '连接中' : '未连接')),
          tone: view.state === 'connected' ? 'success' : (view.state === 'disconnected' ? 'error' : 'warn'),
          message: String(bridgeStatusSummary?.sseStatus?.message || '').trim()
        };
    const collapsed = bridgePanelCollapsed === true;
    const badgeText = floatingPanelCore.summarizePanelHeaderBadge({
      sseStatus: bridgeStatusSummary?.sseStatus,
      runningTasksCount: view.runningCount,
      pendingCount: view.pendingCount
    });
    const modeLabel = bridgeStatusSummary?.mode === 'full' ? '全自动' : '半自动';
    const shortChat = view.chatId ? view.chatId.slice(0, 8) : '未进入';
    const streak = Number(bridgeStatusSummary?.autoContinueStreak ?? autoContinueConfig.streak) || 0;
    const maxStreak = Number(bridgeStatusSummary?.autoContinueMaxStreak ?? autoContinueConfig.maxStreak) || 2000;
    const categorized = collapsed
      ? null
      : floatingPanelCore.buildCategorizedFeeds({
          summary: bridgeStatusSummary,
          localItems: localPanelFeed ? localPanelFeed.list() : [],
          remoteEvents: Array.isArray(bridgeStatusSummary?.recentEvents) ? bridgeStatusSummary.recentEvents : [],
          pendingCallbacks,
          limitPerCategory: bridgePanelFeedTab === 'all' ? 4 : 8
        });

    const renderResult = bridgePanelViewInstance.render({
      visible: bridgePanelVisible !== false,
      collapsed,
      dark,
      autoApproveEnabled,
      channel,
      sseStatus: bridgeStatusSummary?.sseStatus,
      badgeText,
      modeLabel,
      shortChat,
      bound: view.bound,
      runningCount: view.runningCount,
      geminiWebRunning: view.geminiWebRunning,
      geminiWebQueued: view.geminiWebQueued,
      pendingCount: view.pendingCount,
      streak,
      maxStreak,
      feedTab: bridgePanelFeedTab,
      categorized
    });

    if (renderResult?.layoutChanged || (renderResult?.feedUpdated && bridgePanelPosition)) {
      applyBridgePanelPosition();
    }
  }

  function ensureBridgePanel(group) {
    if (!floatingPanelCore || !floatingPanelView || !group) return null;
    if (bridgePanelVisible === false) {
      if (bridgePanelEl) bridgePanelEl.style.display = 'none';
      undockPanelChildrenToCorner();
      return null;
    }

    const existingHost = (typeof document.getElementById === 'function' ? document.getElementById(BRIDGE_PANEL_ID) : null)
      || (bridgePanelEl && bridgePanelEl.isConnected ? bridgePanelEl : null);
    if (!existingHost || !bridgePanelViewInstance || bridgePanelViewInstance.host !== existingHost) {
      if (bridgePanelViewInstance) {
        try { bridgePanelViewInstance.destroy(); } catch {}
        bridgePanelViewInstance = null;
      }
      if (existingHost) {
        try { existingHost.remove?.(); } catch {}
      }
      bridgePanelViewInstance = floatingPanelView.createFloatingPanelView({
        doc: document,
        win: window,
        core: floatingPanelCore,
        ids: {
          panelId: BRIDGE_PANEL_ID,
          headerId: BRIDGE_PANEL_HEADER_ID,
          toggleId: BRIDGE_PANEL_TOGGLE_ID,
          bodyId: BRIDGE_PANEL_BODY_ID,
          actionsId: BRIDGE_PANEL_ACTIONS_ID,
          metricsId: BRIDGE_PANEL_METRICS_ID,
          feedId: BRIDGE_PANEL_FEED_ID,
          approveToggleId: BRIDGE_PANEL_APPROVE_TOGGLE_ID,
          refreshId: BRIDGE_PANEL_REFRESH_ID
        },
        handlers: {
          onToggleCollapse: () => {
            bridgePanelCollapsed = !bridgePanelCollapsed;
            persistPanelSetting({ bridgePanelCollapsed }, { debounceMs: 80 });
            renderBridgePanel();
          },
          onResetPosition: () => {
            bridgePanelPosition = null;
            persistPanelSetting({ bridgePanelPosition: null });
            applyBridgePanelPosition();
          },
          onDragMove: (pos) => {
            bridgePanelPosition = pos;
          },
          onDragEnd: (pos) => {
            bridgePanelPosition = pos;
            persistPanelSetting({ bridgePanelPosition }, { debounceMs: 120 });
          },
          onToggleApprove: () => {
            autoApproveEnabled = !autoApproveEnabled;
            persistPanelSetting({ autoApproveEnabled }, { debounceMs: 80 });
            if (autoApproveEnabled) scheduleAutoApproveScan(100);
            renderBridgePanel();
          },
          onRefresh: (btn) => {
            if (btn) btn.textContent = '…';
            refreshBridgeStatusFromBackground();
            fetchPendingCallbacksFromBackground();
            if (panelRefreshResetTimer) clearTimeout(panelRefreshResetTimer);
            panelRefreshResetTimer = setTimeout(() => {
              panelRefreshResetTimer = null;
              if (bridgePanelRefreshBtn === btn && btn) btn.textContent = '↻';
            }, 450);
          },
          onSelectFeedTab: (tabId) => {
            bridgePanelFeedTab = tabId;
            renderBridgePanel();
          }
        }
      });
      if (!bridgePanelViewInstance) return null;
      bridgePanelEl = bridgePanelViewInstance.host;
      bridgePanelRefreshBtn = bridgePanelViewInstance.refreshBtn;
      (document.body || document.documentElement)?.appendChild?.(bridgePanelEl);
    }

    bridgePanelViewInstance.dockStatusDot(bridgeStatusWrap);
    bridgePanelViewInstance.dockQuickActions(group);
    renderBridgePanel();
    applyBridgePanelPosition();
    return bridgePanelEl;
  }

  function startThemeObserver() {
    if (themeObserver) return;
    const handleThemeUpdate = () => {
      if (quickContinueBtn) applyQuickContinueButtonTheme(quickContinueBtn);
      if (appendContinueBtn) applyQuickContinueButtonTheme(appendContinueBtn);
      if (typeof renderBridgeStatusDot === 'function') renderBridgeStatusDot();
      else if (typeof renderBridgePanel === 'function') renderBridgePanel();
    };
    try {
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        colorSchemeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        onColorSchemeChange = handleThemeUpdate;
        if (typeof colorSchemeMediaQuery?.addEventListener === 'function') {
          colorSchemeMediaQuery.addEventListener('change', onColorSchemeChange);
        } else if (typeof colorSchemeMediaQuery?.addListener === 'function') {
          colorSchemeMediaQuery.addListener(onColorSchemeChange);
        }
      }
    } catch {}
    try {
      if (typeof MutationObserver === 'function') {
        themeObserver = new MutationObserver(handleThemeUpdate);
        const opts = { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] };
        if (document.documentElement) themeObserver.observe(document.documentElement, opts);
        if (document.body) themeObserver.observe(document.body, opts);
      }
    } catch {
      themeObserver = null;
    }
  }

  function stopThemeObserver() {
    if (themeObserver) {
      try { themeObserver.disconnect(); } catch {}
      themeObserver = null;
    }
    if (colorSchemeMediaQuery && onColorSchemeChange) {
      try {
        if (typeof colorSchemeMediaQuery.removeEventListener === 'function') {
          colorSchemeMediaQuery.removeEventListener('change', onColorSchemeChange);
        } else if (typeof colorSchemeMediaQuery.removeListener === 'function') {
          colorSchemeMediaQuery.removeListener(onColorSchemeChange);
        }
      } catch {}
    }
    colorSchemeMediaQuery = null;
    onColorSchemeChange = null;
  }

  function ensureQuickContinueButton() {
    const dedupeById = (id) => {
      let list = [];
      try {
        if (typeof document.querySelectorAll === 'function') {
          list = Array.from(document.querySelectorAll(`#${id}`) || []);
        } else if (typeof document.getElementById === 'function') {
          const single = document.getElementById(id);
          if (single) list = [single];
        }
      } catch {}
      for (let i = 1; i < list.length; i += 1) {
        try { list[i]?.remove?.(); } catch {}
      }
      return list[0] || null;
    };
    const existingGroup = dedupeById(QUICK_CONTINUE_GROUP_ID) || (quickContinueGroup && quickContinueGroup.isConnected ? quickContinueGroup : null);
    const existingQuick = dedupeById(QUICK_CONTINUE_BTN_ID) || (quickContinueBtn && quickContinueBtn.isConnected ? quickContinueBtn : null);
    const existingAppend = dedupeById(APPEND_CONTINUE_BTN_ID) || (appendContinueBtn && appendContinueBtn.isConnected ? appendContinueBtn : null);

    let group = existingGroup;
    if (!group) {
      group = document.createElement('div');
      group.id = QUICK_CONTINUE_GROUP_ID;
      group.setAttribute('data-t3-own-ui', '1');
      group.style.cssText = [
        'position:fixed',
        'right:16px',
        'bottom:16px',
        'z-index:2147483645',
        'display:flex',
        'align-items:center',
        'gap:6px'
      ].join(';');
    }
    let quickBtn = existingQuick;
    if (!quickBtn) {
      quickBtn = document.createElement('button');
      quickBtn.id = QUICK_CONTINUE_BTN_ID;
      quickBtn.textContent = '快速续跑';
      styleQuickActionButton(quickBtn, '门禁模式：空闲且输入框为空时自动填入并发送');
      quickBtn.addEventListener('click', (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        triggerQuickContinue().catch(() => {});
      });
    } else {
      applyQuickContinueButtonTheme(quickBtn);
    }
    let appendBtn = existingAppend;
    if (!appendBtn) {
      appendBtn = document.createElement('button');
      appendBtn.id = APPEND_CONTINUE_BTN_ID;
      appendBtn.textContent = '追加续跑';
      styleQuickActionButton(appendBtn, '无门禁模式：不发送，直接向输入框末尾追加续跑文本');
      appendBtn.addEventListener('click', (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        triggerAppendContinue().catch(() => {});
      });
    } else {
      applyQuickContinueButtonTheme(appendBtn);
    }
    if (quickBtn.parentElement !== group) group.appendChild?.(quickBtn);
    if (appendBtn.parentElement !== group) group.appendChild?.(appendBtn);
    if (!group.isConnected) {
      (document.body || document.documentElement)?.appendChild?.(group);
    }
    quickContinueGroup = group;
    quickContinueBtn = quickBtn;
    appendContinueBtn = appendBtn;
    if (typeof ensureBridgeStatusDot === 'function') {
      ensureBridgeStatusDot(group);
    }
    if (typeof ensureBridgePanel === 'function' && floatingPanelCore) {
      ensureBridgePanel(group);
    }
    layoutCornerOverlays();
    return quickBtn;
  }

  function removeQuickContinueButton() {
    if (typeof removeBridgePanel === 'function') {
      removeBridgePanel();
    }
    if (typeof removeBridgeStatusDot === 'function') {
      removeBridgeStatusDot();
    }
    if (quickContinueFeedbackTimer) {
      clearTimeout(quickContinueFeedbackTimer);
      quickContinueFeedbackTimer = null;
    }
    if (appendContinueFeedbackTimer) {
      clearTimeout(appendContinueFeedbackTimer);
      appendContinueFeedbackTimer = null;
    }
    quickContinueInFlight = false;
    appendContinueInFlight = false;
    try {
      if (typeof document.querySelectorAll === 'function') {
        for (const id of [QUICK_CONTINUE_GROUP_ID, QUICK_CONTINUE_BTN_ID, APPEND_CONTINUE_BTN_ID]) {
          for (const node of Array.from(document.querySelectorAll(`#${id}`) || [])) {
            node?.remove?.();
          }
        }
      }
    } catch {}
    for (const ref of [quickContinueBtn, appendContinueBtn, quickContinueGroup]) {
      if (ref) {
        try { ref.remove?.(); } catch {}
      }
    }
    quickContinueGroup = null;
    quickContinueBtn = null;
    appendContinueBtn = null;
  }

  function layoutCornerOverlays() {
    const gap = 10;
    const viewportHeight = window.innerHeight || 800;
    const viewportWidth = window.innerWidth || 1280;
    let cursorBottom = 16;
    const quickHost = (typeof document.getElementById === 'function' ? document.getElementById(QUICK_CONTINUE_GROUP_ID) : null)
      || quickContinueGroup
      || (typeof document.getElementById === 'function' ? document.getElementById(QUICK_CONTINUE_BTN_ID) : null)
      || quickContinueBtn;
    const quickDockedInPanel = Boolean(
      quickHost
      && typeof quickHost.closest === 'function'
      && quickHost.closest(`#${BRIDGE_PANEL_ID}`)
    );
    if (quickHost && quickHost.isConnected && !quickDockedInPanel) {
      let quickBottom = cursorBottom;
      try {
        const inputEl = findInput();
        const composerEl = inputEl?.closest?.('rich-textarea') || inputEl;
        const inputRect = composerEl?.getBoundingClientRect?.();
        if (inputRect && inputRect.width > 0 && inputRect.height > 0) {
          const btnLeftEstimate = viewportWidth - 245;
          if (inputRect.right > btnLeftEstimate && inputRect.bottom > viewportHeight - 64 && inputRect.top > 120) {
            quickBottom = Math.min(viewportHeight - 80, Math.max(16, Math.round(viewportHeight - inputRect.top + 10)));
          }
        }
      } catch {}
      quickHost.style.bottom = `${quickBottom}px`;
      const quickHeight = quickHost.offsetHeight || 30;
      cursorBottom = quickBottom + quickHeight + gap;
    }
    const pendingEl = document.getElementById('t3-pending-indicator');
    if (pendingEl && pendingEl.isConnected) {
      pendingEl.style.bottom = `${cursorBottom}px`;
      const pendingHeight = pendingEl.offsetHeight || 0;
      if (pendingHeight > 0) cursorBottom += pendingHeight + gap;
      else cursorBottom = Math.max(110, cursorBottom + 94);
    }
    const autoBar = document.getElementById('t3-auto-continue-bar');
    if (autoBar && autoBar.isConnected) {
      autoBar.style.bottom = `${cursorBottom}px`;
      const autoHeight = autoBar.offsetHeight || 0;
      if (autoHeight > 0) cursorBottom += autoHeight + gap;
      else cursorBottom += 58;
    }
    const toast = document.getElementById('t3-gemini-bridge-toast');
    if (!toast) return;
    const toastBottom = Math.min(cursorBottom, Math.max(16, viewportHeight - 120));
    toast.style.bottom = `${toastBottom}px`;
  }

  function fetchPendingCallbacksFromBackground() {
    chrome.runtime.sendMessage({ target: 'background', type: 'get-pending-callbacks' })
      .then((response) => {
        if (response?.ok && Array.isArray(response.pendingCallbacks)) {
          updatePendingCallbacks(response.pendingCallbacks);
        }
      })
      .catch(() => {});
  }

  function isOwnPendingUiNode(node) {
    const element = node && node.nodeType === 1 ? node : node?.parentElement;
    if (!element) return false;
    return Boolean(element.closest?.(OWN_UI_SELECTOR) || (element.id && GEMINI_OWN_UI_IDS.has(element.id)));
  }

  function swallowOwnUiTrustedEvent(event) {
    const element = event?.target && event.target.nodeType === 1 ? event.target : event?.target?.parentElement;
    if (element && (
      element.id === QUICK_CONTINUE_GROUP_ID
      || element.id === QUICK_CONTINUE_BTN_ID
      || element.id === APPEND_CONTINUE_BTN_ID
      || element.id === BRIDGE_PANEL_ID
      || element.closest?.(`#${QUICK_CONTINUE_GROUP_ID}`)
      || element.closest?.(`#${BRIDGE_PANEL_ID}`)
    )) {
      return;
    }
    if (event?.isTrusted && isOwnPendingUiNode(event.target)) {
      event.stopPropagation();
    }
  }

  function escapeHtmlText(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function escapeHtmlAttr(value) {
    return escapeHtmlText(value);
  }

  async function updatePendingCallbacks(list) {
    pendingCallbacks = Array.isArray(list) ? list : [];
    if (pendingCallbacks.length === 0) pendingIndicatorExpanded = false;
    bridgeStatusSummary = { ...bridgeStatusSummary, pendingCount: pendingCallbacks.length };
    renderPendingIndicator();
    if (typeof renderBridgeStatusDot === 'function') renderBridgeStatusDot();
  }

  function getTailPreview(text, maxChars = 80) {
    const normalized = normalizeAutoText(text);
    if (!normalized) return '';
    return normalized.length > maxChars ? normalized.slice(-maxChars) : normalized;
  }

  function cancelAutoContinue(reason = '', actionOverride = 'cancelled') {
    if (autoContinueCountdownTimer) {
      clearInterval(autoContinueCountdownTimer);
      autoContinueCountdownTimer = null;
    }
    if (autoContinueFireTimer) {
      clearTimeout(autoContinueFireTimer);
      autoContinueFireTimer = null;
    }
    const pendingSnapshot = autoContinuePending ? { ...autoContinuePending } : null;
    const hadPending = Boolean(pendingSnapshot);
    autoContinuePending = null;
    removeAutoContinueBar();
    if (hadPending && reason) {
      recordAutoContinueResult({
        action: actionOverride || 'cancelled',
        reason,
        fingerprint: pendingSnapshot.fingerprint || autoContinueLastFingerprint,
        matchedSelector: pendingSnapshot.matchedSelector || lastMatchedSelector,
        tailPreview: pendingSnapshot.tailPreview || getTailPreview(lastAssistantTailText)
      });
      showToast(`已取消自动续跑（${reason}）`, 'warn');
    }
  }

  function recordAutoContinueResult(result) {
    chrome.runtime.sendMessage({
      target: 'background',
      type: 'auto-continue-record',
      result
    }).catch(() => {});
  }

  async function incrementAutoContinueStreak(maxStreak) {
    try {
      const response = await chrome.runtime.sendMessage({
        target: 'background',
        type: 'auto-continue-increment',
        maxStreak
      });
      if (response?.ok) {
        autoContinueConfig.streak = Number(response.streak) || 0;
        return autoContinueConfig.streak;
      }
    } catch {
      // ignore SW wake failures; next context refresh will resync
    }
    autoContinueConfig.streak = Math.min(maxStreak, (Number(autoContinueConfig.streak) || 0) + 1);
    return autoContinueConfig.streak;
  }

  async function clearAutoContinueStreakOnManualSend() {
    try {
      const response = await chrome.runtime.sendMessage({ target: 'background', type: 'auto-continue-reset' });
      if (response?.ok) autoContinueConfig.streak = 0;
    } catch {
      autoContinueConfig.streak = 0;
    }
  }

  async function reportAutoContinueStatus(status, detail = '', extra = {}) {
    try {
      await chrome.runtime.sendMessage({
        target: 'background',
        type: 'auto-continue-record',
        result: {
          action: status,
          reason: detail,
          fingerprint: extra.fingerprint || '',
          matchedRule: extra.matchedRule || '',
          matchedSelector: extra.matchedSelector || lastMatchedSelector,
          tailPreview: extra.tailPreview || getTailPreview(lastAssistantTailText),
          guard: extra.guard || ''
        }
      });
    } catch {
      // Status reporting is diagnostic only; never block auto-continue.
    }
  }

  async function maybeTriggerAutoContinue(fingerprint, messageText, settingsOverride = null) {
    const config = await refreshAutoContinueContext();
    if (!config.bound || !config.enabled) return { action: 'skipped', reason: '自动续跑未开启或标签页未绑定' };
    if (autoContinuePending) return { action: 'skipped', reason: '已有待发送续跑' };
    if (isGenerating()) return { action: 'skipped', reason: '页面仍在生成' };
    if (getInputPendingText().length > 0) return { action: 'skipped', reason: '输入框已有用户输入' };
    if (hasApprovalOrChoiceCard()) return { action: 'skipped', reason: '页面存在确认或选项卡片' };

    const settings = settingsOverride || await getSettingsForMention();
    const toolName = String(settings.autoMentionToolName || '').trim();
    const verdict = rules?.evaluateAutoContinueTail
      ? rules.evaluateAutoContinueTail(messageText, { toolName })
      : { match: false, reason: 'rules-missing' };
    if (!verdict.match) {
      await reportAutoContinueStatus('no-match', verdict.reason || '未命中规则', { fingerprint });
      return { action: 'no-match', reason: verdict.reason || '未命中规则' };
    }

    const actionText = verdict.actionText || '继续';
    const scenarioLabel = verdict.scenario === 'B'
      ? '工具脱绑重挂'
      : (verdict.scenario === 'mention' ? '@工具续发' : '上限续跑');
    if (Number(config.streak) >= Number(config.maxStreak)) {
      showToast(`已达到连续自动续跑上限（${config.maxStreak} 次），已暂停自动回复“${actionText}”`, 'warn');
      recordAutoContinueResult({ action: 'paused-limit', reason: `连续上限 ${config.maxStreak} 次`, fingerprint, matchedRule: verdict.reason });
      return { action: 'paused-limit', reason: `连续上限 ${config.maxStreak} 次` };
    }

    autoContinueLastFingerprint = fingerprint;
    const nextCount = Math.min(config.maxStreak, Number(config.streak || 0) + 1);
    autoContinuePending = {
      fingerprint,
      messageText,
      reason: verdict.reason,
      scenario: verdict.scenario || 'A',
      scenarioLabel,
      actionText,
      startedAt: Date.now(),
      deadline: Date.now() + AUTO_CONTINUE_COOLDOWN_MS,
      nextCount,
      maxStreak: config.maxStreak,
      matchedSelector: lastMatchedSelector,
      tailPreview: getTailPreview(messageText)
    };
    recordAutoContinueResult({
      action: 'scheduled',
      reason: `已触发(${scenarioLabel})：${actionText}`,
      fingerprint,
      matchedRule: verdict.reason,
      matchedSelector: autoContinuePending.matchedSelector,
      tailPreview: autoContinuePending.tailPreview
    });

    const updateCountdown = () => {
      if (!autoContinuePending) return;
      const left = Math.max(0, Math.ceil((autoContinuePending.deadline - Date.now()) / 1000));
      setAutoContinueBarText(`${left}秒后自动发送「${autoContinuePending.actionText}」（${autoContinuePending.scenarioLabel}，第 ${autoContinuePending.nextCount}/${autoContinuePending.maxStreak} 次）`);
      if (left <= 0 && autoContinueCountdownTimer) {
        clearInterval(autoContinueCountdownTimer);
        autoContinueCountdownTimer = null;
      }
    };
    updateCountdown();
    autoContinueCountdownTimer = setInterval(updateCountdown, 250);

    const pendingKey = `${Date.now()}:${Math.random()}`;
    autoContinuePending.key = pendingKey;
    autoContinueFireTimer = setTimeout(async () => {
      if (!autoContinuePending || autoContinuePending.key !== pendingKey) return;
      autoContinueFireTimer = null;
      const current = await refreshAutoContinueContext();
      if (!autoContinuePending || autoContinuePending.key !== pendingKey) return;
      if (!current.bound || !current.enabled) {
        cancelAutoContinue('开关或绑定状态已变化');
        return;
      }
      const remainingMs = autoContinuePending.deadline - Date.now();
      if (remainingMs > 30) {
        autoContinuePending.startedAt = Date.now() + remainingMs - AUTO_CONTINUE_COOLDOWN_MS;
        autoContinueFireTimer = setTimeout(async () => {
          if (!autoContinuePending || autoContinuePending.key !== pendingKey) return;
          autoContinueFireTimer = null;
          await firePendingAutoContinue(pendingKey);
        }, remainingMs + 20);
        return;
      }
      await firePendingAutoContinue(pendingKey);
    }, AUTO_CONTINUE_COOLDOWN_MS + 40);

    async function firePendingAutoContinue(pendingKey) {
      if (!autoContinuePending || autoContinuePending.key !== pendingKey) return;
      const current = await refreshAutoContinueContext();
      if (!autoContinuePending || autoContinuePending.key !== pendingKey) return;
      if (!current.bound || !current.enabled) {
        cancelAutoContinue('开关或绑定状态已变化');
        return;
      }
      if (isGenerating()) {
        cancelAutoContinue('页面重新开始生成');
        return;
      }
      if (getInputPendingText().length > 0) {
        cancelAutoContinue('输入框已有用户输入');
        return;
      }
      if (hasApprovalOrChoiceCard()) {
        cancelAutoContinue('页面出现确认/选项卡片');
        return;
      }
      if (Number(current.streak) >= Number(current.maxStreak)) {
        cancelAutoContinue(`已达到连续次数上限 ${current.maxStreak}`, 'paused-limit');
        return;
      }

      const pendingReason = autoContinuePending?.reason || '';
      const pendingAction = autoContinuePending?.actionText || '继续';
      const pendingScenario = autoContinuePending?.scenario || 'A';
      const pendingScenarioLabel = autoContinuePending?.scenarioLabel || '上限续跑';
      const pendingSelector = autoContinuePending?.matchedSelector || lastMatchedSelector;
      const pendingTailPreview = autoContinuePending?.tailPreview || getTailPreview(lastAssistantTailText);
      autoContinuePending = null;
      removeAutoContinueBar();
      const item = {
        callbackId: `auto-continue-${Date.now()}`,
        callbackText: pendingAction,
        mode: 'full',
        autoSendAllowed: true,
        event: {},
        manual: false,
        targetChatUrl: normalizeTargetChatUrl(location.href),
        autoContinue: { scenario: pendingScenario, scenarioLabel: pendingScenarioLabel }
      };
      autoContinueProgrammaticSend = true;
      let result;
      try {
        result = await processItem(item);
      } finally {
        autoContinueProgrammaticSend = false;
      }
      if (result.action === 'sent' || result.action === 'filled') {
        await incrementAutoContinueStreak(current.maxStreak);
        recordAutoContinueResult({
          action: result.action,
          reason: result.action === 'sent'
            ? `已触发(${pendingScenarioLabel})：已自动发送「${pendingAction}」`
            : (result.fallbackReason || `已触发(${pendingScenarioLabel})：已填入「${pendingAction}」待手动发送`),
          fingerprint: autoContinueLastFingerprint,
          matchedRule: pendingReason,
          matchedSelector: pendingSelector,
          tailPreview: pendingTailPreview
        });
        if (result.action === 'sent') showToast(`已自动发送「${pendingAction}」（${pendingScenarioLabel}）`);
      } else if (result.action === 'queued' && result.retryable === true) {
        enqueue(item);
        recordAutoContinueResult({
          action: 'queued',
          reason: result.reason || '自动续跑已排队',
          fingerprint: autoContinueLastFingerprint,
          matchedSelector: pendingSelector,
          tailPreview: pendingTailPreview
        });
      } else {
        recordAutoContinueResult({
          action: 'skipped',
          reason: result.reason || '自动续跑未能写入（当前会话或输入框状态不允许）',
          fingerprint: autoContinueLastFingerprint,
          matchedSelector: pendingSelector,
          tailPreview: pendingTailPreview
        });
      }
    }
    return { action: 'scheduled', scenario: autoContinuePending.scenario, actionText };
  }

  function captureAutoContinueBaseline() {
    assistantEpoch += 1;
    const selection = collectAssistantMessageSelection();
    lastMatchedSelector = selection.selector || '';
    const baselineEntries = selection.nodes.map((node) => ({
      node,
      fingerprint: createAssistantFingerprint(getAssistantMessageText(node))
    }));
    assistantTurnTracker?.captureBaseline(baselineEntries);
    lastAssistantFingerprint = '';
    generationSeenAt = 0;
    assistantBaselineReady = true;
    assistantSignature = createAssistantObserverSignature();
  }

  async function reportGuardOnce(guard, detail, extra = {}) {
    const key = `${guard}|${extra.fingerprint || ''}|${detail}`;
    const stamp = Date.now();
    if (key === lastGuardDiagKey && stamp - lastGuardDiagAt < 2500) return;
    lastGuardDiagKey = key;
    lastGuardDiagAt = stamp;
    await reportAutoContinueStatus('no-match', detail, { ...extra, guard });
  }

  async function evaluateLatestAssistantMessage() {
    if (assistantCheckRunning) {
      assistantCheckQueued = true;
      return;
    }
    if (!assistantBaselineReady) captureAutoContinueBaseline();
    assistantCheckRunning = true;
    const epoch = assistantEpoch;
    try {
      const generatingNow = isGenerating();
      await refreshAutoContinueContext();
      if (epoch !== assistantEpoch) return;
      if (!autoContinueConfig.bound) {
        await reportGuardOnce('not-bound', '当前标签页未绑定，跳过自动续跑检测', {
          matchedSelector: lastMatchedSelector
        });
        return;
      }
      if (!autoContinueConfig.enabled) {
        await reportGuardOnce('auto-continue-disabled', '自动续跑开关已关闭', {
          matchedSelector: lastMatchedSelector
        });
        return;
      }
      const selection = collectAssistantMessageSelection();
      lastMatchedSelector = selection.selector || '';
      const nodes = selection.nodes;
      let latest = '';
      let latestNode = null;
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const text = getAssistantMessageText(nodes[i]);
        if (text) {
          latest = text;
          latestNode = nodes[i];
          break;
        }
      }
      if (!latest || !latestNode) {
        lastAssistantTailText = '';
        lastAssistantFingerprint = '';
        await reportAutoContinueStatus('no-assistant-node', '未找到助手消息节点', {
          matchedSelector: lastMatchedSelector,
          tailPreview: ''
        });
        return;
      }
      lastAssistantTailText = latest;
      const fingerprint = createAssistantFingerprint(latest);
      const lastUserNode = findLastUserMessageNode();
      const latestIsAfterLastUser = isLatestAssistantAfterLastUser(latestNode);
      if (generatingNow || isGenerating()) {
        generationSeenAt = now();
        await reportGuardOnce('generating', '页面仍在生成中，等待结束后评估', {
          fingerprint,
          matchedSelector: lastMatchedSelector,
          tailPreview: getTailPreview(latest)
        });
        scheduleStableAssistantCheck(false, true);
        return;
      }
      generationSeenAt = 0;
      const preview = latest.length > 220 ? `${latest.slice(0, 100)}…${latest.slice(-100)}` : latest;
      const decision = assistantTurnTracker
        ? assistantTurnTracker.checkCandidate({
          node: latestNode,
          fingerprint,
          lastUserNode,
          isAfterLastUser: latestIsAfterLastUser,
          generating: false
        })
        : { eligible: true, reason: '' };
      if (!decision.eligible) {
        const historical = decision.reason === 'before-last-user' || decision.reason === 'baseline-history';
        await reportGuardOnce(decision.reason, historical
          ? '检测到历史旧助手节点或用户消息之前的节点，按护栏不触发'
          : '同一助手节点/轮次已处理，按护栏不重复触发', {
          fingerprint,
          matchedSelector: lastMatchedSelector,
          tailPreview: getTailPreview(latest)
        });
        return;
      }
      if (observerHelpers?.isLatestAssistantTurnEligible) {
        const eligible = observerHelpers.isLatestAssistantTurnEligible({
          generating: false,
          latestFingerprint: fingerprint,
          latestIsHistorical: decision.reason === 'baseline-history' || decision.reason === 'before-last-user',
          sameNodeProcessedSameFingerprint: decision.reason === 'same-node-same-fingerprint',
          sameTurnAlreadyProcessed: decision.reason === 'same-turn-same-fingerprint',
          latestNodeKey: assistantTurnTracker ? assistantTurnTracker.getNodeIdentity(latestNode) : '',
          lastNodeKey: '',
          lastEvaluatedFingerprint: '',
          latestIsAfterLastUser,
          latestIsOnLatestTurn: latestIsAfterLastUser
        });
        if (!eligible) {
          await reportGuardOnce('turn-guard-blocked', '最新助手消息被轮次/边界护栏拦截', {
            fingerprint,
            tailPreview: getTailPreview(latest)
          });
          return;
        }
      }
      const settings = await getSettingsForMention();
      const result = await maybeTriggerAutoContinue(fingerprint, latest, settings);
      if (epoch !== assistantEpoch) return;
      if (result?.action === 'scheduled' || result?.action === 'no-match' || result?.action === 'paused-limit') {
        autoContinueLastFingerprint = fingerprint;
        if (result.action === 'scheduled' || result.action === 'paused-limit') {
          assistantTurnTracker?.markProcessed(latestNode, fingerprint, lastUserNode);
        }
        lastAssistantFingerprint = fingerprint;
      } else if (result?.action === 'skipped') {
        await reportAutoContinueStatus('no-match', `暂时跳过：${result.reason}`, {
          fingerprint,
          matchedSelector: lastMatchedSelector,
          tailPreview: getTailPreview(latest),
          guard: `skipped:${result.reason || 'unknown'}`
        });
      }
      if (result?.action === 'no-match') {
        await reportAutoContinueStatus('no-match', `${result.reason}｜${preview}`, { fingerprint });
      }
    } finally {
      assistantCheckRunning = false;
      if (assistantCheckQueued) {
        assistantCheckQueued = false;
        setTimeout(() => scheduleStableAssistantCheck(true, true), 50);
      }
    }
  }

  function scheduleStableAssistantCheck(immediate = false, force = false) {
    if (!assistantBaselineReady) captureAutoContinueBaseline();
    assistantMutationAt = Date.now();
    const signature = createAssistantObserverSignature();
    if (!immediate && !force && signature === assistantSignature && !isGenerating()) return;
    assistantSignature = signature;
    if (assistantStableTimer) clearTimeout(assistantStableTimer);
    const waitMs = immediate ? 120 : AUTO_CONTINUE_STABLE_MS;
    assistantStableTimer = setTimeout(() => {
      assistantStableTimer = null;
      const latestSignature = createAssistantObserverSignature();
      if (assistantSignature !== latestSignature) {
        scheduleStableAssistantCheck(false, true);
        return;
      }
      if (isGenerating()) {
        scheduleStableAssistantCheck(false, true);
        return;
      }
      evaluateLatestAssistantMessage().catch(() => {});
    }, waitMs);
  }

  function startAutoContinueWatcher() {
    if (autoContinuePollTimer) return;
    captureAutoContinueBaseline();
    refreshAutoContinueContext().then((context) => {
      if (context?.bound && autoContinueConfig.enabled) {
        reportAutoContinueStatus('no-match', '页面初始化，历史消息不触发').catch(() => {});
      }
    }).catch(() => {});
    onAutoContinueActivity();
    autoContinuePollTimer = setInterval(() => {
      if (cleanupIfContextInvalidated()) return;
      if (!assistantBaselineReady) captureAutoContinueBaseline();
      const signature = createAssistantObserverSignature();
      if (signature && signature !== assistantSignature) {
        scheduleStableAssistantCheck();
      }
    }, AUTO_CONTINUE_POLL_MS);
  }

  function busyReason() {
    const guard = getBusyGuardState();
    return guard.busy ? (guard.busyReason || '页面忙碌') : '';
  }

  function hasFocusedOrDraftInput() {
    // Only non-empty drafts are an unconditional hard block. An empty focused
    // input is normal after Gemini switches chats and is governed by the
    // idle-window logic in getBusyReasons instead.
    return Boolean(getEditingState().hasDraft);
  }

  function showToast(text, kind = 'info') {
    let host = document.getElementById('t3-gemini-bridge-toast');
    if (!host) {
      host = document.createElement('div');
      host.id = 't3-gemini-bridge-toast';
      host.style.cssText = [
        'position:fixed',
        'right:20px',
        'bottom:20px',
        'z-index:2147483647',
        'max-width:460px',
        'padding:12px 16px',
        'border-radius:10px',
        'font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif',
        'box-shadow:0 6px 24px rgba(0,0,0,.28)',
        'color:#fff',
        'transition:opacity .2s ease',
        'pointer-events:none'
      ].join(';');
      (document.body || document.documentElement).appendChild(host);
    }
    host.style.background = kind === 'warn' ? '#b45309' : kind === 'error' ? '#b91c1c' : '#1d4ed8';
    host.textContent = text;
    host.style.opacity = '1';
    layoutCornerOverlays();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (host) host.style.opacity = '0';
    }, 6000);
  }

  function dispatchInputEvents(el, text, inputType = 'insertText') {
    const isTextarea = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
    if (isTextarea) {
      try {
        el.dispatchEvent(new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType,
          data: text
        }));
      } catch {}
    }
    try {
      if (isTextarea) {
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType,
          data: text
        }));
      } else {
        // For contenteditable (Quill/Angular), notify input/change without
        // re-supplying synthetic beforeinput/textInput data payloads that an
        // editor listener could interpret as an extra insertion.
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (isTextarea) {
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ', code: 'Space' }));
    }
  }

  function isOwnUiInputEvent(event) {
    const target = event?.target;
    const el = target && target.nodeType === 1 ? target : target?.parentElement;
    return Boolean(el && el.closest?.('#t3-auto-continue-bar, #t3-gemini-bridge-toast'));
  }

  function setNativeValue(el, text) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) descriptor.set.call(el, text);
    else el.value = text;
  }

  function selectEditableContents(el) {
    el.focus();
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function isStaleReverseDispatchDraft(text) {
    const clean = sanitizeVisibleInputText(text);
    if (!clean) return false;
    return /\[本地反向派单任务\s*\|\s*origin:\s*local_caller\]/i.test(clean);
  }

  async function clearEditableInput(el) {
    if (!el || !el.isConnected) {
      return { ok: false, remainingText: '', reason: 'input-disconnected' };
    }
    el.focus?.();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      setNativeValue(el, '');
      dispatchInputEvents(el, '', 'deleteContentBackward');
      const remaining = getInputText(el);
      return { ok: remaining.trim() === '', remainingText: remaining };
    }
    selectEditableContents(el);
    try {
      document.execCommand?.('delete', false);
    } catch {}
    await sleep(25);
    const afterExecVisible = getInputText(el);
    const afterExecRaw = sanitizeVisibleInputText(el.textContent || '');
    if (afterExecVisible.trim() !== '' || afterExecRaw.trim() !== '') {
      selectEditableContents(el);
      try {
        if (typeof InputEvent === 'function') {
          el.dispatchEvent?.(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: 'deleteContentBackward'
          }));
        }
      } catch {}
      try {
        document.execCommand?.('selectAll', false);
      } catch {}
      try {
        document.execCommand?.('delete', false);
      } catch {}
      await sleep(25);
    }
    const afterBeforeInputVisible = getInputText(el);
    const afterBeforeInputRaw = sanitizeVisibleInputText(el.textContent || '');
    if (afterBeforeInputVisible.trim() !== '' || afterBeforeInputRaw.trim() !== '') {
      selectEditableContents(el);
      try {
        el.dispatchEvent?.(new KeyboardEvent('keydown', {
          key: 'Backspace',
          code: 'Backspace',
          keyCode: 8,
          which: 8,
          bubbles: true,
          cancelable: true,
          composed: true
        }));
      } catch {}
      try {
        if (typeof InputEvent === 'function') {
          el.dispatchEvent?.(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: 'deleteByCut'
          }));
        }
      } catch {}
      await sleep(20);
    }
    const afterCutVisible = getInputText(el);
    const afterCutRaw = sanitizeVisibleInputText(el.textContent || '');
    if (afterCutVisible.trim() !== '' || afterCutRaw.trim() !== '') {
      try {
        if (typeof el.replaceChildren === 'function') el.replaceChildren();
        else el.textContent = '';
      } catch {
        el.textContent = '';
      }
      await sleep(15);
    }
    dispatchInputEvents(el, '', 'deleteContentBackward');
    el.dispatchEvent?.(new KeyboardEvent('keyup', { bubbles: true, key: 'Backspace', code: 'Backspace' }));
    const remainingVisible = getInputText(el);
    const remainingRaw = sanitizeVisibleInputText(el.textContent || '');
    const isEmpty = remainingVisible.trim() === '' && remainingRaw.trim() === '';
    return {
      ok: isEmpty,
      remainingText: remainingVisible || remainingRaw
    };
  }

  async function cleanupOwnedFill(el, expectedText, targetChatUrl = '') {
    if (!el || !el.isConnected) return { attempted: false, cleaned: false };
    if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
      return { attempted: false, cleaned: false };
    }
    const current = getInputText(el);
    if (!current || !isOwnedExtensionDraft(current, expectedText)) {
      return { attempted: false, cleaned: false };
    }
    const cleared = await clearEditableInput(el);
    return { attempted: true, cleaned: cleared.ok };
  }

  async function fillInput(text, meta = {}) {
    const expectedText = String(text ?? '');
    const el = findInput();
    if (!el) {
      return recordFillDiag({
        ...meta,
        stage: 'pre-check',
        ok: false,
        action: 'queued',
        reason: '未找到 Gemini 输入框',
        expectedLen: expectedText.length
      });
    }
    const beforeText = getInputText(el);
    if (hasBlockingDraftInput(el)) {
      return recordFillDiag({
        ...meta,
        stage: 'pre-check',
        ok: false,
        action: 'rejected-draft',
        reason: '输入框已有未发送文本，已中止写入以保护用户输入',
        beforeLen: beforeText.length,
        expectedLen: expectedText.length,
        inputTag: el.tagName || '',
        inputClass: typeof el.className === 'string' ? el.className : ''
      });
    }

    const cleared = await clearEditableInput(el);
    const clearedText = getInputText(el);
    if (!cleared.ok || clearedText.trim() !== '') {
      return recordFillDiag({
        ...meta,
        stage: 'pre-clear',
        ok: false,
        action: 'fill-failed',
        reason: '写入前未能彻底清空输入框，已中止写入以避免重复拼接',
        beforeLen: beforeText.length,
        clearedLen: clearedText.length,
        afterLen: clearedText.length,
        expectedLen: expectedText.length,
        inputTag: el.tagName || '',
        inputClass: typeof el.className === 'string' ? el.className : ''
      });
    }

    let execInserted = false;
    let afterExecLen = 0;
    let usedFallback = false;
    let afterFallbackLen = 0;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      setNativeValue(el, expectedText);
      dispatchInputEvents(el, expectedText, 'insertText');
      afterExecLen = getInputText(el).length;
    } else {
      el.focus?.();
      selectEditableContents(el);
      try {
        execInserted = Boolean(document.execCommand?.('insertText', false, expectedText));
      } catch {
        execInserted = false;
      }
      // Lexical-based editors reconcile execCommand/beforeinput updates
      // asynchronously (microtask / rAF). Wait briefly before concluding the
      // composer is still empty so we never stack a fallback write on top.
      for (const waitMs of [0, 25, 50, 75]) {
        if (getInputText(el).trim() !== '') break;
        if (waitMs > 0) await sleep(waitMs);
      }
      afterExecLen = getInputText(el).length;
      if (getInputText(el).trim() === '') {
        usedFallback = true;
        el.textContent = expectedText;
        dispatchInputEvents(el, expectedText, 'insertText');
        await sleep(30);
        afterFallbackLen = getInputText(el).length;
      } else {
        dispatchInputEvents(el, '', 'insertText');
      }
      el.dispatchEvent?.(new KeyboardEvent('keyup', { bubbles: true, key: ' ', code: 'Space' }));
      const selection = window.getSelection?.();
      if (selection && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }

    const afterText = getInputText(el);
    const matched = inputTextMatchesExpected(afterText, expectedText);
    if (!matched) {
      let cleanedUp = false;
      if (afterText.trim() !== '') {
        cleanedUp = (await clearEditableInput(el)).ok;
      }
      const diag = recordFillDiag({
        ...meta,
        stage: 'post-verify',
        ok: false,
        action: 'fill-failed',
        reason: afterText.trim()
          ? '写入后校验正文不一致，已自动清理避免残留脏草稿'
          : '输入框写入后仍为空，等待下一轮重试',
        beforeLen: beforeText.length,
        clearedLen: 0,
        afterLen: afterText.length,
        expectedLen: expectedText.length,
        matched: false,
        cleanedUp,
        inputTag: el.tagName || '',
        inputClass: typeof el.className === 'string' ? el.className : '',
        execInserted,
        afterExecLen,
        usedFallback,
        afterFallbackLen
      });
      return { ...diag, wrote: true, retryable: true };
    }

    const diag = recordFillDiag({
      ...meta,
      stage: 'insert',
      ok: true,
      action: 'filled',
      reason: '',
      beforeLen: beforeText.length,
      clearedLen: 0,
      afterLen: afterText.length,
      expectedLen: expectedText.length,
      matched: true,
      cleanedUp: false,
      inputTag: el.tagName || '',
      inputClass: typeof el.className === 'string' ? el.className : '',
      execInserted,
      afterExecLen,
      usedFallback,
      afterFallbackLen
    });
    return { ...diag, wrote: true };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isButtonEnabled(btn) {
    if (!btn || !btn.isConnected) return false;
    if (typeof isExtensionOwnUiElement === 'function' && isExtensionOwnUiElement(btn)) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.hasAttribute('disabled')) return false;
    try {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(btn) : null;
      if (style && style.pointerEvents === 'none') return false;
    } catch {}
    return isVisible(btn);
  }

  async function waitForSendButton(timeoutMs = SEND_WAIT_MS, targetChatUrl = '') {
    const started = now();
    while (now() - started < timeoutMs) {
      if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
        return { button: null, targetMismatch: true };
      }
      const input = findInput();
      const btn = findSendButton();
      if (btn && isButtonEnabled(btn) && !isGenerating()) return { button: btn, targetMismatch: false };
      if (input && input.isConnected) {
        dispatchInputEvents(input, getInputText(input));
      }
      await sleep(150);
    }
    if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
      return { button: null, targetMismatch: true };
    }
    return { button: findSendButton(), targetMismatch: false };
  }

  // Wait until the just-filled text is visibly settled in the composer. After a
  // SPA chat switch Gemini's rich-textarea/Angular can briefly expose an empty or
  // partially rendered innerText; a one-shot check here would abort auto-send
  // even though the fill actually succeeded. Target URL must stay pinned.
  async function waitForFilledTextSettled(targetChatUrl, expectedText, timeoutMs = FILLED_TEXT_WAIT_MS) {
    const started = now();
    const normalizedExpected = String(expectedText || '').replace(/\s+/g, ' ').trim();
    let lastText = '';
    let lastChangeAt = now();
    let mismatchSince = 0;
    while (now() - started < timeoutMs) {
      if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
        return { ok: false, action: 'rejected-target', reason: '发送前检测到会话已切换，已中止自动发送' };
      }
      const input = findInput();
      if (input) {
        const current = getInputText(input).replace(/\s+/g, ' ').trim();
        if (current && inputTextMatchesExpected(current, normalizedExpected)) {
          mismatchSince = 0;
          if (current !== lastText) {
            lastText = current;
            lastChangeAt = now();
          } else if (now() - lastChangeAt >= 220) {
            return { ok: true, action: 'settled' };
          }
        } else if (current) {
          // Give the framework one short grace window to finish converting a
          // mention chip or replace a stale text snapshot. Only reject if the
          // mismatch persists, so real user typing still aborts the send.
          if (!mismatchSince) mismatchSince = now();
          if (now() - mismatchSince >= 400) {
            return { ok: false, action: 'rejected-draft', reason: '发送前检测到输入框内容发生变化，已中止自动发送' };
          }
        } else {
          mismatchSince = 0;
          lastText = '';
          lastChangeAt = now();
          dispatchInputEvents(input, getInputText(input));
        }
      }
      await sleep(150);
    }
    const input = findInput();
    const finalText = input ? getInputText(input).replace(/\s+/g, ' ').trim() : '';
    if (finalText && inputTextMatchesExpected(finalText, normalizedExpected)) {
      return { ok: true, action: 'settled' };
    }
    if (finalText) {
      return { ok: false, action: 'rejected-draft', reason: '发送前检测到输入框内容发生变化，已中止自动发送' };
    }
    return {
      ok: false,
      action: 'queued',
      reason: '输入框文本尚未稳定，已清理本次预填并等待下一轮重试',
      retryable: true
    };
  }

  function tryClickSend(btn) {
    if (!btn || !btn.isConnected) return false;
    if (!isButtonEnabled(btn)) return false;
    try {
      btn.click();
      return true;
    } catch {
      return false;
    }
  }

  function dismissComposerPopupIfAny(input) {
    if (!input || !input.isConnected || typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false;
    try {
      const popups = document.querySelectorAll('[role="listbox"], [role="menu"], .mat-mdc-autocomplete-panel');
      let hasVisiblePopup = false;
      for (const popup of popups) {
        if (typeof isExtensionOwnUiElement === 'function' && isExtensionOwnUiElement(popup)) continue;
        if (popup.closest?.('header, nav, [role="navigation"]')) continue;
        if (typeof isVisible === 'function' && isVisible(popup)) {
          hasVisiblePopup = true;
          break;
        }
      }
      if (!hasVisiblePopup) return false;
      const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
      input.dispatchEvent(new KeyboardEvent('keydown', esc));
      input.dispatchEvent(new KeyboardEvent('keyup', esc));
      return true;
    } catch {
      return false;
    }
  }

  function tryPressEnter(input) {
    if (!input || !input.isConnected) return false;
    if (typeof dismissComposerPopupIfAny === 'function') dismissComposerPopupIfAny(input);
    const common = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', common));
    input.dispatchEvent(new KeyboardEvent('keypress', common));
    input.dispatchEvent(new KeyboardEvent('keyup', common));
    return true;
  }

  async function waitForSendStarted(timeoutMs = 2400) {
    const waitBudget = Math.max(300, Number(timeoutMs) || 2400);
    const started = now();
    while (now() - started < waitBudget) {
      if (isGenerating()) return true;
      const input = findInput();
      if (input && getInputText(input).length === 0) return true;
      await sleep(140);
    }
    return false;
  }

  async function processItem(item) {
    const isQuickContinue = item?.quickContinue === true;
    const isReverseDispatch = item?.reverseDispatch === true;
    const targetChatUrl = String(item?.targetChatUrl || '');
    const expectedConversationId = String(
      item?.expectedConversationId || item?.event?.conversationId || item?.event?.sourceChatId || ''
    ).trim();
    const isTargetAllowed = () => (
      isReverseDispatch
        ? (targetChatUrl
            ? isCurrentChatTarget(targetChatUrl)
            : (typeof location === 'undefined' || !location.hostname || location.hostname === 'gemini.google.com'))
        : (isQuickContinue
            ? (!targetChatUrl || isCurrentChatTarget(targetChatUrl))
            : isExpectedConversationMatched(targetChatUrl, expectedConversationId))
    );
    if (!isQuickContinue && !isReverseDispatch) {
      if (!targetChatUrl || !isExpectedConversationMatched(targetChatUrl, expectedConversationId)) {
        return {
          ok: false,
          action: 'url_mismatch',
          errorCode: 'url_mismatch',
          reason: 'url_mismatch：当前 Gemini 会话路径与目标 conversationId 不一致，已拒绝写入输入框',
          retryable: false
        };
      }
    } else if (typeof location !== 'undefined' && location.hostname && location.hostname !== 'gemini.google.com') {
      return {
        ok: false,
        action: 'url_mismatch',
        errorCode: 'url_mismatch',
        reason: '当前页面不是 Gemini 会话页',
        retryable: false
      };
    }
    const input = findInput();
    if (!input) return { ok: false, action: 'queued', reason: '未找到 Gemini 输入框', retryable: true };
    const initialInputText = getInputText(input);
    const reverseExpected = isReverseDispatch ? String(item.callbackText || '').trim() : '';
    const reuseSameReverseDraft = Boolean(
      isReverseDispatch
      && reverseExpected
      && inputTextMatchesExpected(initialInputText, reverseExpected)
    );
    const staleReverseDraft = Boolean(
      isReverseDispatch
      && !reuseSameReverseDraft
      && typeof isStaleReverseDispatchDraft === 'function'
      && isStaleReverseDispatchDraft(initialInputText)
    );
    if (hasBlockingDraftInput(input) && !reuseSameReverseDraft && !staleReverseDraft) {
      const beforeLen = getInputText(input).length;
      recordFillDiag({
        callbackId: item.callbackId,
        eventId: item.event?.eventId || '',
        threadId: item.event?.threadId || '',
        targetChatUrl,
        stage: 'pre-check',
        ok: false,
        action: 'rejected-draft',
        reason: '输入框已有未发送文本，已中止写入以保护用户输入',
        beforeLen,
        inputTag: input.tagName || ''
      });
      return {
        ok: false,
        action: 'rejected-draft',
        reason: '输入框已有未发送文本，已中止写入以保护用户输入',
        retryable: false
      };
    }
    if (processing) {
      return { ok: false, action: 'queued', reason: '上一条发送仍在处理中', retryable: true };
    }
    if (!isQuickContinue && !isReverseDispatch) {
      const busy = busyReason();
      if (busy) return { ok: false, action: 'queued', reason: busy, retryable: true };
    } else if (isGenerating()) {
      return { ok: false, action: 'busy-generating', reason: 'Gemini 正在生成回复，请稍候', retryable: false };
    }

    processing = true;
    const previousProgrammaticSend = autoContinueProgrammaticSend;
    autoContinueProgrammaticSend = true;
    let durableClaimKey = '';
    let durableClaimReleaseTimer = null;
    let sendConfirmed = false;
    let sendAttempted = false;
    let wroteInThisAttempt = false;
    let outgoingText = '';
    let wantAutoSend = false;
    const diagMeta = {
      callbackId: item.callbackId,
      eventId: item.event?.eventId || '',
      threadId: item.event?.threadId || '',
      targetChatUrl
    };
    try {
      if (isReverseDispatch) {
        outgoingText = String(item.callbackText || '').trim();
      } else {
        const settings = await getSettingsForMention();
        const rawMentionName = String(settings.autoMentionToolName || '').trim();
        const mentionName = isQuickContinue
          ? (rawMentionName || 'Local Windows Dev Mcp')
          : (settings.autoMentionEnabled !== false ? rawMentionName : '');
        outgoingText = withMentionPrefix(mentionName, item.callbackText);
      }
      diagMeta.expectedLen = outgoingText.length;
      wantAutoSend = !item.manual && item.mode === 'full' && item.autoSendAllowed === true;
      const sendOnceKey = String(item.event?.eventId || item.callbackId || '');
      const shouldClaimSend = Boolean(sendOnceKey && item.fromBackgroundQueue && wantAutoSend);
      const claimedKey = shouldClaimSend ? `t3-inflight-send:${sendOnceKey}` : '';
      if (item.id && pendingConsumption?.isConsumed) {
        try {
          const stored = await chrome.storage.local.get('consumedPendingKeys');
          if (pendingConsumption.isConsumed(stored.consumedPendingKeys || [], item)) {
            return { ok: false, action: 'already-consumed', reason: '该回调已消费，跳过重复写入', retryable: false };
          }
        } catch {}
      }
      const currentInput = findInput();
      if (!currentInput) {
        return { ok: false, action: 'queued', reason: '未找到 Gemini 输入框', retryable: true };
      }
      if (!isTargetAllowed()) {
        return {
          ok: false,
          action: 'url_mismatch',
          errorCode: 'url_mismatch',
          reason: 'url_mismatch：写入前检测到会话路径已切换，已拒绝写入输入框',
          retryable: false
        };
      }
      const canReuseCurrentReverseDraft = Boolean(
        isReverseDispatch
        && outgoingText
        && inputTextMatchesExpected(getInputText(currentInput), outgoingText)
      );
      if (!canReuseCurrentReverseDraft) {
        if (
          isReverseDispatch
          && typeof isStaleReverseDispatchDraft === 'function'
          && isStaleReverseDispatchDraft(getInputText(currentInput))
        ) {
          await clearEditableInput(currentInput);
        }
        if (hasBlockingDraftInput(currentInput)) {
          recordFillDiag({
            ...diagMeta,
            stage: 'pre-check',
            ok: false,
            action: 'rejected-draft',
            reason: '输入框已有未发送文本，已中止写入',
            beforeLen: getInputText(currentInput).length,
            inputTag: currentInput.tagName || ''
          });
          return { ok: false, action: 'rejected-draft', reason: '输入框已有未发送文本，已中止写入', retryable: false };
        }
        const fillResult = await fillInput(outgoingText, diagMeta);
        wroteInThisAttempt = fillResult.wrote === true;
        if (!fillResult.ok) {
          if (wroteInThisAttempt) {
            await cleanupOwnedFill(findInput(), outgoingText, targetChatUrl);
          }
          return {
            ok: false,
            action: fillResult.action || 'fill-failed',
            reason: fillResult.reason || '输入框未能填入文本',
            retryable: fillResult.retryable === true,
            fillDiag: fillResult
          };
        }
      } else {
        wroteInThisAttempt = true;
      }
      await sleep(SETTLE_AFTER_FILL_MS);

      if (!wantAutoSend) {
        if (!isTargetAllowed()) {
          return { ok: false, action: 'rejected-target', reason: '填入后检测到会话已切换', retryable: false };
        }
        const suffix = item.manual ? '，请确认后手动发送' : '，请确认后手动回车发送';
        const afterSemi = findInput();
        const semiText = afterSemi ? getInputText(afterSemi) : '';
        recordFillDiag({
          ...diagMeta,
          stage: 'done',
          ok: true,
          action: 'filled',
          reason: '',
          afterLen: semiText.length,
          matched: inputTextMatchesExpected(semiText, outgoingText),
          inputTag: afterSemi?.tagName || ''
        });
        showToast(`T3 回调已填入${suffix}`);
        return { ok: true, action: 'filled', fillDiag: lastFillDiag };
      }
      // Acquire the durable duplicate-send guard only immediately before the
      // actual send click. It is released in finally for every non-sent
      // outcome, so busy/draft/fill failures can never leave a permanent lock.
      if (shouldClaimSend) {
        if (inFlightSendKeys.has(claimedKey)) {
          await cleanupOwnedFill(findInput(), outgoingText, targetChatUrl);
          return { ok: false, action: 'duplicate-send', reason: '同一回调正在发送或已发送', retryable: false };
        }
        const claimed = await chrome.storage.local.get(claimedKey);
        if (claimed && claimed[claimedKey]) {
          await cleanupOwnedFill(findInput(), outgoingText, targetChatUrl);
          return { ok: false, action: 'duplicate-send', reason: '同一回调正在发送或已发送', retryable: false };
        }
        inFlightSendKeys.add(claimedKey);
        durableClaimKey = claimedKey;
        await chrome.storage.local.set({ [claimedKey]: Date.now() }).catch(() => {});
        // Keep an ambiguous "click returned but send was not confirmed" lock
        // briefly so a retry loop cannot immediately click send a second time.
        durableClaimReleaseTimer = setTimeout(() => {
          inFlightSendKeys.delete(claimedKey);
          chrome.storage.local.remove(claimedKey).catch(() => {});
        }, INFLIGHT_SEND_LOCK_TTL_MS);
      }
      const settled = await waitForFilledTextSettled(targetChatUrl, outgoingText, FILLED_TEXT_WAIT_MS);
      if (!settled.ok) {
        if (settled.action === 'rejected-target') {
          return { ok: false, action: 'rejected-target', reason: settled.reason, retryable: false };
        }
        const cur = findInput();
        const curText = cur ? getInputText(cur) : '';
        if (settled.retryable === true || (cur && isTargetAllowed() && isOwnedExtensionDraft(curText, outgoingText))) {
          const cleaned = await cleanupOwnedFill(cur, outgoingText, targetChatUrl);
          recordFillDiag({
            ...diagMeta,
            stage: 'settle',
            ok: false,
            action: 'queued',
            reason: settled.reason,
            afterLen: curText.length,
            cleanedUp: cleaned.cleaned,
            inputTag: cur?.tagName || ''
          });
          return {
            ok: false,
            action: 'queued',
            reason: cleaned.cleaned ? '写入内容未稳定，已清理本次填入并等待下一轮重试' : settled.reason,
            retryable: true,
            fillDiag: lastFillDiag
          };
        }
        recordFillDiag({
          ...diagMeta,
          stage: 'settle',
          ok: false,
          action: settled.action || 'rejected-draft',
          reason: settled.reason,
          afterLen: curText.length,
          cleanedUp: false,
          inputTag: cur?.tagName || ''
        });
        return { ok: false, action: settled.action || 'rejected-draft', reason: settled.reason, retryable: false, fillDiag: lastFillDiag };
      }

      const isHiddenTab = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const sendButtonWait = await waitForSendButton(SEND_WAIT_MS, targetChatUrl);
      if (sendButtonWait?.targetMismatch) {
        return { ok: false, action: 'rejected-target', reason: '等待发送按钮期间会话已切换，已中止发送', retryable: false };
      }
      let btn = sendButtonWait?.button || null;
      if ((!btn || !isButtonEnabled(btn)) && (isReverseDispatch || isHiddenTab)) {
        const extraWait = await waitForSendButton(6000, targetChatUrl);
        if (extraWait?.targetMismatch) {
          return { ok: false, action: 'rejected-target', reason: '等待发送按钮期间会话已切换，已中止发送', retryable: false };
        }
        if (extraWait?.button && isButtonEnabled(extraWait.button)) btn = extraWait.button;
      }
      if (!btn || !isButtonEnabled(btn)) {
        await sleep(200);
        if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
          return { ok: false, action: 'rejected-target', reason: '等待发送按钮期间会话已切换，已中止发送', retryable: false };
        }
        const retryBtn = findSendButton();
        if (retryBtn && isButtonEnabled(retryBtn)) btn = retryBtn;
      }
      if (!isTargetAllowed()) {
        return {
          ok: false,
          action: 'url_mismatch',
          errorCode: 'url_mismatch',
          reason: 'url_mismatch：点击发送前检测到会话路径已切换，已中止发送',
          retryable: false
        };
      }
      const sendDiag = {
        sendBtnFound: Boolean(btn),
        sendBtnEnabled: Boolean(btn && isButtonEnabled(btn)),
        sendBtnId: String(btn?.id || ''),
        sendBtnLabel: String(
          btn?.getAttribute?.('aria-label')
          || btn?.getAttribute?.('data-test-id')
          || btn?.getAttribute?.('data-testid')
          || btn?.getAttribute?.('title')
          || ''
        ).slice(0, 80),
        sendMethod: ''
      };
      sendAttempted = true;
      let clicked = tryClickSend(btn);
      if (clicked) sendDiag.sendMethod = 'click';
      if (!clicked) {
        if (!isTargetAllowed()) {
          return {
            ok: false,
            action: 'url_mismatch',
            errorCode: 'url_mismatch',
            reason: 'url_mismatch：点击发送前会话已切换，已中止发送',
            retryable: false
          };
        }
        btn = findSendButton();
        clicked = tryClickSend(btn);
        if (clicked) {
          sendDiag.sendBtnFound = true;
          sendDiag.sendBtnEnabled = true;
          sendDiag.sendBtnId = String(btn?.id || '');
          sendDiag.sendMethod = 'click';
        }
      }
      if (!clicked) {
        const current = findInput();
        tryPressEnter(current);
        sendDiag.sendMethod = 'enter';
      }

      const startWaitBudget = (isReverseDispatch || isHiddenTab) ? 4500 : 2400;
      const started = await waitForSendStarted(startWaitBudget);
      if (!started) {
        const stillInput = findInput();
        if (stillInput && getInputText(stillInput).length > 0) {
          const currentText = getInputText(stillInput).replace(/\s+/g, ' ').trim();
          const expectedText = String(outgoingText || '').replace(/\s+/g, ' ').trim();
          if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
            return { ok: false, action: 'rejected-target', reason: '兜底发送前检测到会话已切换，已中止发送', retryable: false };
          }
          if (!inputTextMatchesExpected(currentText, expectedText)) {
            if (isOwnedExtensionDraft(currentText, expectedText)) {
              const cleaned = await cleanupOwnedFill(stillInput, outgoingText, targetChatUrl);
              recordFillDiag({
                ...diagMeta,
                ...sendDiag,
                stage: 'send',
                ok: false,
                action: 'queued',
                reason: '兜底发送前检测到半截填入内容，已清理并等待重试',
                afterLen: currentText.length,
                cleanedUp: cleaned.cleaned,
                inputTag: stillInput.tagName || ''
              });
              return { ok: false, action: 'queued', reason: '输入框内容异常，已清理并等待重试', retryable: true, fillDiag: lastFillDiag };
            }
            return { ok: false, action: 'rejected-draft', reason: '兜底发送前检测到输入框内容已变化，已中止自动发送', retryable: false };
          }
          // The first click may have reached Gemini but not yet updated the
          // composer. Confirm the text is unchanged and only then retry the
          // send button once; never click the same button repeatedly.
          dispatchInputEvents(stillInput, getInputText(stillInput));
          const lateWaitBudget = (isReverseDispatch || isHiddenTab) ? 4000 : SEND_WAIT_MS;
          const lateWait = await waitForSendButton(lateWaitBudget, targetChatUrl);
          if (lateWait?.targetMismatch) {
            return { ok: false, action: 'rejected-target', reason: '兜底发送前检测到会话已切换，已中止发送', retryable: false };
          }
          if (lateWait?.button && isButtonEnabled(lateWait.button)) {
            sendDiag.sendBtnFound = true;
            sendDiag.sendBtnEnabled = true;
            sendDiag.sendBtnId = String(lateWait.button?.id || '');
            sendDiag.sendBtnLabel = String(
              lateWait.button?.getAttribute?.('aria-label')
              || lateWait.button?.getAttribute?.('data-test-id')
              || lateWait.button?.getAttribute?.('data-testid')
              || lateWait.button?.getAttribute?.('title')
              || ''
            ).slice(0, 80);
            tryClickSend(lateWait.button);
            sendDiag.sendMethod = sendDiag.sendMethod ? `${sendDiag.sendMethod}+click` : 'click';
            const lateStarted = await waitForSendStarted((isReverseDispatch || isHiddenTab) ? 2000 : 350);
            if (!lateStarted && (isReverseDispatch || isHiddenTab)) {
              const postClickInput = findInput();
              if (postClickInput && !isGenerating() && inputTextMatchesExpected(getInputText(postClickInput), outgoingText)) {
                tryPressEnter(postClickInput);
                sendDiag.sendMethod = `${sendDiag.sendMethod}+enter`;
                await waitForSendStarted(2000);
              }
            }
          } else {
            tryPressEnter(stillInput);
            sendDiag.sendMethod = sendDiag.sendMethod ? `${sendDiag.sendMethod}+enter` : 'enter';
            await waitForSendStarted((isReverseDispatch || isHiddenTab) ? 2500 : 350);
          }
        }
      }

      const after = findInput();
      const afterText = after ? getInputText(after) : '';
      const stillHasText = Boolean(after && afterText.trim() !== '' && inputTextMatchesExpected(afterText, outgoingText));
      if (!stillHasText || isGenerating()) {
        sendConfirmed = true;
        recordFillDiag({
          ...diagMeta,
          ...sendDiag,
          stage: 'done',
          ok: true,
          action: 'sent',
          reason: '',
          afterLen: afterText.length,
          matched: true,
          cleanedUp: false,
          inputTag: after?.tagName || ''
        });
        showToast(item.reverseDispatch
          ? `已自动发送反向派单任务（${item.event?.taskId || item.callbackId}）`
          : (item.quickContinue
              ? `已发送「${outgoingText}」（快速续跑）`
              : (item.autoContinue
                  ? `已自动发送「${item.callbackText}」（${item.autoContinue.scenarioLabel}）`
                  : 'T3 回调已填入并自动发送')));
        return { ok: true, action: 'sent', fillDiag: lastFillDiag };
      }

      const cleaned = await cleanupOwnedFill(after, outgoingText, targetChatUrl);
      const retryReason = cleaned.cleaned
        ? '发送按钮未就绪或点击未生效，已清理本次填入并等待重试'
        : '发送按钮未就绪或点击未生效，等待下一轮重试';
      recordFillDiag({
        ...diagMeta,
        ...sendDiag,
        stage: 'send',
        ok: false,
        action: 'queued',
        reason: retryReason,
        afterLen: afterText.length,
        matched: stillHasText,
        cleanedUp: cleaned.cleaned,
        inputTag: after?.tagName || ''
      });
      showToast(`T3 回调：${retryReason}`, 'warn');
      return { ok: false, action: 'queued', reason: retryReason, retryable: true, fillDiag: lastFillDiag };
    } catch (err) {
      let cleanedUp = false;
      if (wroteInThisAttempt && !sendConfirmed && wantAutoSend && outgoingText && isTargetAllowed()) {
        cleanedUp = (await cleanupOwnedFill(findInput(), outgoingText, targetChatUrl)).cleaned;
      }
      recordFillDiag({
        ...diagMeta,
        stage: 'error',
        ok: false,
        action: 'queued',
        cleanedUp,
        reason: err?.message || String(err)
      });
      return { ok: false, action: 'queued', reason: err?.message || String(err), retryable: true, fillDiag: lastFillDiag };
    } finally {
      if (durableClaimKey && !sendConfirmed && sendAttempted) {
        // A send click may have reached Gemini but confirmation timed out.
        // Keep the short TTL lock so a retry cannot immediately double-send.
      } else if (durableClaimKey && !sendConfirmed) {
        if (durableClaimReleaseTimer) clearTimeout(durableClaimReleaseTimer);
        inFlightSendKeys.delete(durableClaimKey);
        await chrome.storage.local.remove(durableClaimKey).catch(() => {});
      } else if (durableClaimKey && sendConfirmed && durableClaimReleaseTimer) {
        clearTimeout(durableClaimReleaseTimer);
      }
      autoContinueProgrammaticSend = previousProgrammaticSend;
      processing = false;
      persistQueue().catch(() => {});
      onDomActivity();
      if (assistantBaselineReady) {
        setTimeout(() => scheduleStableAssistantCheck(false, true), 120);
      }
    }
  }

  function persistQueue() {
    try {
      return chrome.storage.local.set({
        [QUEUE_KEY]: pendingQueue.map((item) => ({ ...item }))
      }).catch(() => {});
    } catch {
      // ignore storage errors
      return Promise.resolve();
    }
  }

  async function restoreQueue() {
    try {
      const stored = await chrome.storage.local.get(QUEUE_KEY);
      const items = Array.isArray(stored[QUEUE_KEY]) ? stored[QUEUE_KEY] : [];
      let removedLocalTest = false;
      for (const item of items) {
        if (!item || !item.callbackText) continue;
        const threadId = String(item.event?.threadId || item.threadId || '');
        if (threadId === 'local-test') {
          removedLocalTest = true;
          continue;
        }
        const id = item.event?.eventId || item.callbackId;
        if (id && queuedIds.has(id)) continue;
        if (id) queuedIds.add(id);
        pendingQueue.push(item);
      }
      if (removedLocalTest) {
        chrome.storage.local.set({
          [QUEUE_KEY]: pendingQueue.map((item) => ({ ...item }))
        }).catch(() => {});
      }
      if (pendingQueue.length > 0) scheduleIdleProcessing();
    } catch {
      // ignore storage errors
    }
  }

  function enqueue(item) {
    if (!item || !item.callbackText) return;
    if (String(item.event?.threadId || item.threadId || '') === 'local-test') return;
    const id = item.event?.eventId || item.callbackId;
    if (id && queuedIds.has(id)) return;
    if (id) queuedIds.add(id);
    pendingQueue.push(item);
    persistQueue();
    scheduleIdleProcessing();
  }

  function scheduleIdleProcessing(delayMs = IDLE_RETRY_MS) {
    if (idleTimer) return;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (processing || pendingQueue.length === 0) {
        if (pendingQueue.length > 0) scheduleIdleProcessing();
        return;
      }
      const peek = pendingQueue[0];
      if (!peek || !peek.targetChatUrl || !isCurrentChatTarget(peek.targetChatUrl)) {
        pendingQueue.shift();
        const staleId = peek?.event?.eventId || peek?.callbackId;
        if (staleId) queuedIds.delete(staleId);
        persistQueue();
        if (pendingQueue.length > 0) scheduleIdleProcessing(80);
        return;
      }
      if (busyReason() || hasBlockingDraftInput()) {
        scheduleIdleProcessing();
        return;
      }
      const next = pendingQueue.shift();
      const id = next?.event?.eventId || next?.callbackId;
      if (id) queuedIds.delete(id);
      persistQueue();
      const result = await processItem(next);
      if (result.action === 'queued') {
        pendingQueue.unshift(next);
        if (id) queuedIds.add(id);
        persistQueue();
      }
      if (pendingQueue.length > 0) scheduleIdleProcessing();
    }, delayMs);
  }

  function onDomActivity() {
    if (pendingQueue.length === 0) return;
    if (observerTimer) return;
    observerTimer = setTimeout(() => {
      observerTimer = null;
      if (processing || pendingQueue.length === 0) return;
      if (!busyReason()) {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        scheduleIdleProcessing(80);
      }
    }, 180);
  }

  function scheduleAssistantMutationCheck(delayMs = 300) {
    if (assistantMutationCheckTimer) return;
    assistantMutationCheckTimer = setTimeout(() => {
      assistantMutationCheckTimer = null;
      if (cleanupIfContextInvalidated()) return;
      if (!assistantBaselineReady || processing) return;
      const signature = createAssistantObserverSignature();
      if (signature && signature !== assistantSignature) {
        scheduleStableAssistantCheck();
      }
    }, Math.max(120, Number(delayMs) || 300));
  }

  function startObserver() {
    if (observer) return;
    const target = document.body || document.documentElement;
    if (!target) {
      setTimeout(startObserver, 250);
      return;
    }
    try {
      observer = new MutationObserver((mutations) => {
        if (cleanupIfContextInvalidated()) return;
        const panelDetached = bridgePanelVisible !== false && Boolean(floatingPanelCore && floatingPanelView) && (!bridgePanelEl || !bridgePanelEl.isConnected);
        if (!quickContinueGroup || !quickContinueGroup.isConnected || !quickContinueBtn || !quickContinueBtn.isConnected || !appendContinueBtn || !appendContinueBtn.isConnected || panelDetached) {
          ensureQuickContinueButton();
        }
        reportLocationIfChanged();
        const hasNonOwnMutation = mutations.some((mutation) => {
          const mTarget = mutation.target;
          if (isOwnUiNode(mTarget)) return false;
          if (mTarget instanceof Element) {
            if (mTarget.closest(OWN_UI_SELECTOR)) return false;
            const added = Array.from(mutation.addedNodes || []);
            const onlyOwnUi = added.length > 0 && added.every((node) => (
              node.nodeType === Node.ELEMENT_NODE
              && (GEMINI_OWN_UI_IDS.has(node.id) || node.id === 't3-gemini-bridge-toast' || node.matches?.(OWN_UI_SELECTOR))
            ));
            if (onlyOwnUi) return false;
          }
          if (mTarget instanceof Node && mTarget.parentElement?.closest?.(OWN_UI_SELECTOR)) return false;
          return true;
        });
        if (!hasNonOwnMutation) return;

        onDomActivity();
        if (autoApproveEnabled) scheduleAutoApproveScan(280);
        if (assistantBaselineReady && !processing) {
          const relevant = mutations.some((mutation) => {
            const mTarget = mutation.target;
            if (isOwnUiNode(mTarget)) return false;
            if (mTarget instanceof Element) {
              if (mTarget.closest(`rich-textarea, [contenteditable="true"], input, textarea, ${OWN_UI_SELECTOR}`)) return false;
              const added = Array.from(mutation.addedNodes || []);
              const onlyOwnUi = added.length > 0 && added.every((node) => (
                node.nodeType === Node.ELEMENT_NODE
                && (GEMINI_OWN_UI_IDS.has(node.id) || node.id === 't3-gemini-bridge-toast' || node.matches?.(OWN_UI_SELECTOR))
              ));
              if (onlyOwnUi) return false;
            }
            if (mTarget instanceof Node && mTarget.parentElement?.closest?.(`rich-textarea, [contenteditable="true"], input, textarea, ${OWN_UI_SELECTOR}`)) return false;
            return true;
          });
          if (relevant) {
            scheduleAssistantMutationCheck(300);
          }
        }
        if (autoContinuePending && mutations.some((m) => {
          const mTarget = m.target;
          if (isOwnUiNode(mTarget)) return false;
          if (mTarget instanceof Element && (mTarget.closest('rich-textarea') || isOwnUiNode(mTarget))) return false;
          return true;
        })) {
          if (getInputPendingText().length > 0) cancelAutoContinue('输入框已有用户输入');
          else if (isGenerating()) cancelAutoContinue('页面重新开始生成');
        }
      });
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: false,
        characterData: true
      });
    } catch {
      observer = null;
    }
  }

  function installHistoryHook() {
    // No longer monkey-patches history.pushState in Chrome's Isolated World;
    // SPA URL changes are observed directly via window.navigation 'navigatesuccess'
    // and background chrome.tabs.onUpdated.
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      reportLocationIfChanged();
      reportSessionHint(true);
      refreshBoundStateFromStorage();
      refreshBridgeStatusFromBackground();
      fetchPendingCallbacksFromBackground();
      onDomActivity();
      onAutoContinueActivity();
    }
  }

  function onWindowFocus() {
    reportLocationIfChanged();
    reportSessionHint(true);
    refreshBoundStateFromStorage();
    refreshBridgeStatusFromBackground();
    fetchPendingCallbacksFromBackground();
    onDomActivity();
    onAutoContinueActivity();
  }

  function onAutoContinueActivity() {
    if (assistantBaselineReady) scheduleStableAssistantCheck(false, true);
  }

  function onSpaNavigation() {
    ensureQuickContinueButton();
    reportLocationIfChanged();
    if (activeReverseDispatchTask) {
      const currentChatId = extractCurrentChatIdFromUrl(typeof location !== 'undefined' ? location.href : '');
      if (activeReverseDispatchTask.boundChatId && currentChatId !== activeReverseDispatchTask.boundChatId) {
        stopReverseDispatchDomWatcher();
      }
    }
    if (pendingNewChatSubmit && Date.now() <= pendingNewChatSubmit.expiresAt) {
      const normalized = normalizeTargetChatUrl(location.href);
      if (normalized) {
        const pendingPrompt = pendingNewChatSubmit.promptPreview;
        pendingNewChatSubmit = null;
        reportUserSubmit(pendingPrompt, normalized);
      }
    }
    refreshBoundStateFromStorage();
    refreshBridgeStatusFromBackground();
    onAutoContinueActivity();
    if (assistantBaselineRefreshTimer) clearTimeout(assistantBaselineRefreshTimer);
    assistantBaselineRefreshTimer = setTimeout(() => {
      assistantBaselineRefreshTimer = null;
      captureAutoContinueBaseline();
      scheduleStableAssistantCheck(false, true);
    }, 250);
  }

  async function handleAutomatic(msg) {
    const event = msg.event || {};
    const eventId = event.eventId || msg.callbackId || '';
    if (eventId && (inFlightEventIds.has(eventId) || processedEventIds.has(eventId) || queuedIds.has(eventId))) {
      return { ok: true, action: 'duplicate' };
    }
    if (eventId) inFlightEventIds.add(eventId);

    const item = {
      callbackId: msg.callbackId || `cb-${now()}`,
      callbackText: msg.callbackText,
      targetChatUrl: msg.targetChatUrl || event.targetChatUrl || '',
      fromBackgroundQueue: msg.fromBackgroundQueue === true,
      mode: msg.mode === 'full' ? 'full' : 'semi',
      autoSendAllowed: msg.autoSendAllowed === true,
      event,
      manual: false
    };
    const rememberProcessed = () => {
      if (!eventId) return;
      inFlightEventIds.delete(eventId);
      processedEventIds.add(eventId);
      if (processedEventIds.size > MAX_PROCESSED_IDS) {
        const first = processedEventIds.values().next().value;
        processedEventIds.delete(first);
      }
    };
    try {
      if (!item.targetChatUrl || !isCurrentChatTarget(item.targetChatUrl)) {
        return {
          ok: false,
          action: 'rejected-target',
          errorCode: 'url_mismatch',
          reason: 'url_mismatch：当前 Gemini 会话与回调目标会话不一致，已拒绝注入',
          retryable: false
        };
      }
      const expectedId = String(
        item.expectedConversationId || event.conversationId || event.sourceChatId || ''
      ).trim();
      if (expectedId && !isExpectedConversationMatched(item.targetChatUrl, expectedId)) {
        return {
          ok: false,
          action: 'url_mismatch',
          errorCode: 'url_mismatch',
          reason: 'url_mismatch：当前 URL 路径不包含目标 conversationId，已拒绝注入',
          retryable: false
        };
      }
      if (hasBlockingDraftInput()) {
        const input = findInput();
        recordFillDiag({
          callbackId: item.callbackId,
          eventId,
          threadId: event.threadId || '',
          targetChatUrl: item.targetChatUrl,
          stage: 'pre-check',
          ok: false,
          action: 'rejected-draft',
          reason: '输入框已有未发送文本，已中止注入以保护用户输入',
          beforeLen: input ? getInputText(input).length : 0,
          inputTag: input?.tagName || ''
        });
        return {
          ok: false,
          action: 'rejected-draft',
          reason: '输入框已有未发送文本，已中止注入以保护用户输入',
          retryable: false
        };
      }
      const busy = busyReason() || (hasFocusedOrDraftInput() ? '输入框正在编辑' : '');
      if (busy) {
        return { ok: false, action: 'queued', reason: busy, retryable: true };
      }
      const result = await processItem(item);
      if (result.action === 'queued' && result.retryable === true) {
        // Do not remember a transiently queued callback as processed; the page
        // idle queue will retry it and must not be deduped away.
        return result;
      }
      if (result.action === 'sent' || result.action === 'filled') rememberProcessed();
      return result;
    } catch (err) {
      return { ok: false, action: 'queued', reason: err?.message || String(err), retryable: true };
    } finally {
      inFlightEventIds.delete(eventId);
    }
  }

  function stopReverseDispatchDomWatcher() {
    if (reverseDispatchWatcherTimer) {
      clearInterval(reverseDispatchWatcherTimer);
      reverseDispatchWatcherTimer = null;
    }
    activeReverseDispatchTask = null;
  }

  function startReverseDispatchDomWatcher(taskId, baseline = {}) {
    stopReverseDispatchDomWatcher();
    const cleanTaskId = String(taskId || '').trim();
    if (!cleanTaskId) return;
    const STABLE_MS = 5000;
    const GRACE_MS = 3000;
    const initialChatId = String(
      baseline.expectedChatId
      || extractCurrentChatIdFromUrl(typeof location !== 'undefined' ? location.href : '')
      || ''
    ).trim();
    activeReverseDispatchTask = {
      taskId: cleanTaskId,
      boundChatId: initialChatId,
      baselineCount: Number(baseline.count) || 0,
      baselineText: String(baseline.latestText || '').trim(),
      sawActivity: false,
      lastText: '',
      stableSince: 0,
      graceUntil: 0,
      startedAt: now()
    };
    reverseDispatchWatcherTimer = setInterval(() => {
      const state = activeReverseDispatchTask;
      if (!state) {
        stopReverseDispatchDomWatcher();
        return;
      }
      const currentChatId = extractCurrentChatIdFromUrl(typeof location !== 'undefined' ? location.href : '');
      if (!state.boundChatId && currentChatId) {
        state.boundChatId = currentChatId;
      } else if (state.boundChatId && currentChatId !== state.boundChatId) {
        // Tab switched to another chat or back to /app; abort fallback watcher to prevent cross-talk.
        stopReverseDispatchDomWatcher();
        return;
      }
      const generating = isGenerating();
      const messages = collectAssistantMessages();
      const latestText = String(messages[messages.length - 1] || '').trim();
      const hasNewResponse = Boolean(
        latestText && (messages.length > state.baselineCount || latestText !== state.baselineText)
      );
      if (generating) {
        state.sawActivity = true;
        state.stableSince = 0;
        state.graceUntil = 0;
        state.lastText = latestText;
        return;
      }
      if (hasNewResponse) {
        state.sawActivity = true;
      }
      if (!state.sawActivity || !latestText) {
        state.stableSince = 0;
        state.graceUntil = 0;
        return;
      }
      const ts = now();
      if (latestText !== state.lastText) {
        state.lastText = latestText;
        state.stableSince = ts;
        state.graceUntil = 0;
        return;
      }
      if (!state.stableSince) {
        state.stableSince = ts;
        return;
      }
      if (ts - state.stableSince < STABLE_MS) {
        return;
      }
      if (!state.graceUntil) {
        state.graceUntil = ts + GRACE_MS;
        return;
      }
      if (ts < state.graceUntil) {
        return;
      }
      const finalTaskId = state.taskId;
      const finalText = state.lastText;
      stopReverseDispatchDomWatcher();
      chrome.runtime.sendMessage({
        target: 'background',
        type: 'gemini-task-dom-idle',
        taskId: finalTaskId,
        text: finalText,
        chatUrl: location.href
      }).catch(() => {});
    }, 1000);
  }

  function findGeminiTaskModeToggle() {
    const TASK_LABEL_RE = /^(?:任务|任务模式|tasks?|task\s+mode)$/i;
    const CHAT_LABEL_RE = /^(?:对话|聊天|chat|conversation)$/i;
    let candidates;
    try {
      candidates = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"]'));
    } catch {
      return null;
    }
    let fallbackMatch = null;
    for (const el of candidates) {
      if (!el || isOwnUiNode(el)) continue;
      if (typeof el.closest === 'function' && el.closest('header, nav, aside, rich-textarea, [contenteditable="true"]')) continue;
      if (!isVisible(el)) continue;
      if (el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
      const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      const aria = String(el.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (!TASK_LABEL_RE.test(text) && !TASK_LABEL_RE.test(aria)) continue;

      // Prefer a "任务" toggle paired next to "对话" / "Chat"
      let container = el.parentElement || null;
      let hasChatSibling = false;
      for (let depth = 0; depth < 3 && container && !hasChatSibling; depth += 1) {
        if (typeof container.querySelectorAll === 'function') {
          const sibs = Array.from(container.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"]'));
          if (sibs.length >= 2 && sibs.length <= 6) {
            hasChatSibling = sibs.some((s) => {
              if (s === el) return false;
              const st = String(s.textContent || '').replace(/\s+/g, ' ').trim();
              const sa = String(s.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
              return CHAT_LABEL_RE.test(st) || CHAT_LABEL_RE.test(sa);
            });
          }
        }
        container = container.parentElement || null;
      }
      if (hasChatSibling) return el;
      if (!fallbackMatch) fallbackMatch = el;
    }
    return fallbackMatch;
  }

  async function ensureGeminiTaskMode(maxWaitMs = 2400) {
    const deadline = now() + Math.max(400, Number(maxWaitMs) || 2400);
    while (now() <= deadline) {
      const btn = findGeminiTaskModeToggle();
      if (btn) {
        const alreadyActive = btn.getAttribute?.('aria-pressed') === 'true'
          || btn.getAttribute?.('aria-selected') === 'true'
          || btn.getAttribute?.('aria-checked') === 'true';
        if (!alreadyActive) {
          try {
            btn.click();
            recordPanelFeedEvent({
              category: 'client',
              tag: '模式',
              status: 'TASK_MODE',
              title: '已自动切换至「任务」模式',
              detail: '反向派单默认以任务模式执行',
              tone: 'info'
            });
            await sleep(280);
          } catch {}
        }
        return { switched: !alreadyActive, found: true };
      }
      await sleep(160);
    }
    return { switched: false, found: false };
  }

  onMessageListener = (message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return false;

    if (message.type === 't3-gemini-reverse-dispatch') {
      const taskId = String(message.taskId || '').trim();
      const wrappedPrompt = String(message.wrappedPrompt || '').trim();
      const targetChatUrl = normalizeTargetChatUrl(message.targetChatUrl || '');
      if (!taskId || !wrappedPrompt) {
        sendResponse({ ok: false, action: 'invalid', reason: '缺少 taskId 或 wrappedPrompt' });
        return false;
      }
      if (targetChatUrl && !isCurrentChatTarget(targetChatUrl)) {
        sendResponse({
          ok: false,
          taskId,
          action: 'url_mismatch',
          errorCode: 'url_mismatch',
          reason: '当前标签页会话与目标续接会话不一致，已拒绝发送',
          retryable: false,
          url: location.href
        });
        return false;
      }
      const existingMessages = collectAssistantMessages();
      const baseline = {
        count: existingMessages.length,
        latestText: existingMessages[existingMessages.length - 1] || '',
        expectedChatId: targetChatUrl ? extractCurrentChatIdFromUrl(targetChatUrl) : ''
      };
      const item = {
        callbackId: `reverse-${taskId}`,
        callbackText: wrappedPrompt,
        mode: 'full',
        autoSendAllowed: true,
        manual: false,
        reverseDispatch: true,
        targetChatUrl,
        event: { eventId: `reverse-${taskId}`, taskId }
      };
      (async () => {
        await ensureGeminiTaskMode(targetChatUrl ? 500 : 2400);
        const result = await processItem(item);
        if (result?.ok && result.action === 'sent') {
          startReverseDispatchDomWatcher(taskId, baseline);
        }
        return {
          ...result,
          taskId,
          url: location.href
        };
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, taskId, reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 't3-gemini-event') {
      handleAutomatic(message)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 't3-gemini-manual-fill') {
      const targetChatUrl = String(message.targetChatUrl || '');
      if (!targetChatUrl || !isCurrentChatTarget(targetChatUrl)) {
        sendResponse({
          ok: false,
          action: 'rejected-target',
          reason: '当前 Gemini 会话与绑定目标会话不一致，已拒绝写入',
          retryable: false
        });
        return false;
      }
      if (hasBlockingDraftInput()) {
        sendResponse({
          ok: false,
          action: 'rejected-draft',
          reason: '输入框已有未发送文本，已中止写入',
          retryable: false
        });
        return false;
      }
      const item = {
        callbackId: `manual-${now()}`,
        callbackText: message.callbackText,
        targetChatUrl,
        mode: 'semi',
        autoSendAllowed: false,
        event: message.event || {},
        manual: true
      };
      const busy = busyReason() || (hasFocusedOrDraftInput() ? '输入框正在编辑' : '');
      if (busy) {
        sendResponse({ ok: false, action: 'queued', reason: busy, retryable: true });
        return false;
      }
      processItem(item)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 't3-gemini-status') {
      const currentInput = findInput();
      const currentText = currentInput ? getInputText(currentInput) : '';
      sendResponse({
        ok: true,
        busy: Boolean(busyReason()),
        queued: pendingQueue.length,
        url: location.href,
        latestAssistantText: getLatestAssistantText(),
        assistantNodes: collectAssistantMessages().length,
        generating: isGenerating(),
        rulesLoaded: Boolean(rules?.evaluateAutoContinueTail),
        hasInput: Boolean(currentInput),
        inputLen: currentText.length,
        hasDraft: hasBlockingDraftInput(currentInput),
        inputClass: typeof currentInput?.className === 'string' ? currentInput.className : '',
        inputMatchCount: document.querySelectorAll('rich-textarea [contenteditable="true"]').length,
        inputInnerLen: sanitizeVisibleInputText(currentInput?.innerText || '').length,
        inputTextContentLen: sanitizeVisibleInputText(currentInput?.textContent || '').length,
        inputHead: currentText.slice(0, 60),
        inputTail: currentText.slice(-60),
        bootCount: Number(window.__t3GeminiBridgeBootCount || 0),
        lastFillDiag,
        assistantDom: message.includeDom === true ? getAssistantNodeDiagnostics() : null
      });
      return false;
    }

    if (message.type === 't3-gemini-session-info') {
      const chatUrl = routeQueue?.normalizeChatUrl
        ? routeQueue.normalizeChatUrl(message.chatUrl || location.href)
        : '';
      sendResponse({
        ok: true,
        url: location.href,
        chatUrl: chatUrl || '',
        chatId: routeQueue?.extractChatId ? routeQueue.extractChatId(chatUrl || location.href) : '',
        title: document.title || ''
      });
      return false;
    }

    if (message.type === 't3-gemini-busy-state') {
      sendResponse({
        ok: true,
        ...getBusyGuardState(message.settings || null)
      });
      return false;
    }

    if (message.type === 't3-pending-updated') {
      boundTabUrl = String(message.tabUrl || boundTabUrl || '');
      boundTabConfirmed = true;
      updatePendingCallbacks(message.pending || []);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 't3-bridge-status-update') {
      if (message.summary && typeof message.summary === 'object') {
        bridgeStatusSummary = { ...bridgeStatusSummary, ...message.summary };
        if (typeof message.summary.bound === 'boolean') {
          const prevBound = boundTabConfirmed;
          boundTabConfirmed = message.summary.bound;
          if (!boundTabConfirmed) {
            boundTabUrl = '';
            if (prevBound) renderPendingIndicator();
          }
        }
        if (typeof message.summary.bridgePanelVisible === 'boolean' && message.summary.bridgePanelVisible !== bridgePanelVisible) {
          bridgePanelVisible = message.summary.bridgePanelVisible;
          syncBridgePanelVisibility();
        }
        renderBridgeStatusDot();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 't3-gemini-switch-countdown') {
      runSwitchCountdown({
        targetChatTitle: message.targetChatTitle,
        countdownMs: message.countdownMs,
        settings: message.settings || null
      })
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, action: 'failed', reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 't3-gemini-cancel-switch') {
      const cancelled = cancelActiveSwitch('用户取消或手动操作');
      sendResponse({ ok: true, cancelled });
      return false;
    }

    if (message.type === 't3-gemini-switch-chat') {
      try {
        const result = clickSidebarChat(message.chatId, message.targetChatUrl);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, switched: false, reason: err?.message || String(err) });
      }
      return false;
    }

    if (message.type === 't3-gemini-diagnose-auto-continue') {
      (async () => {
        await refreshAutoContinueContext();
        const latest = getLatestAssistantText();
        if (!latest) {
          await reportAutoContinueStatus('no-assistant-node', '未找到助手消息节点');
          sendResponse({ ok: true, action: 'no-assistant-node', reason: '未找到助手消息节点' });
          return;
        }
        const settings = await getSettingsForMention();
        const verdict = rules?.evaluateAutoContinueTail
          ? rules.evaluateAutoContinueTail(latest, { toolName: String(settings.autoMentionToolName || '').trim() })
          : { match: false, reason: 'rules-missing' };
        if (!verdict.match) {
          await reportAutoContinueStatus('no-match', verdict.reason || '未命中规则');
          sendResponse({ ok: true, action: 'no-match', reason: verdict.reason || '未命中规则' });
          return;
        }
        await reportAutoContinueStatus(
          Number(autoContinueConfig.streak) >= Number(autoContinueConfig.maxStreak) ? 'paused-limit' : 'matched',
          verdict.scenario === 'B'
            ? '命中(工具脱绑重挂)'
            : (verdict.scenario === 'mention' ? '命中(@工具续发)' : '命中(上限续跑)'),
          { matchedRule: verdict.reason }
        );
        sendResponse({ ok: true, action: 'matched', scenario: verdict.scenario, reason: verdict.reason });
      })().catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 't3-gemini-wake-queue') {
      onDomActivity();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 't3-auto-continue-context-updated') {
      refreshAutoContinueContext().then(() => {
        if (!autoContinueConfig.enabled && autoContinuePending) cancelAutoContinue('自动续跑已关闭');
        if (autoContinueConfig.enabled) scheduleStableAssistantCheck(true);
        sendResponse({ ok: true });
      }).catch(() => sendResponse({ ok: true }));
      return true;
    }

    if (message.type === 't3-auto-continue-reset') {
      autoContinueConfig.streak = 0;
      bridgeStatusSummary = { ...bridgeStatusSummary, autoContinueStreak: 0 };
      autoContinueLastFingerprint = '';
      captureAutoContinueBaseline();
      if (typeof renderBridgePanel === 'function') renderBridgePanel();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  };
  chrome.runtime.onMessage.addListener(onMessageListener);

  const onInputKeydown = () => {
    // 真实输入通过 userActivityTrustedHandler 记录；程序化按键不污染空闲判定。
    const input = findInput();
    if (input && (getInputText(input).length > 0 || input === document.activeElement || input.contains(document.activeElement))) {
      cancelActiveSwitch('输入框出现用户输入');
    }
    if (input && getInputText(input).length > 0 && autoContinuePending) {
      cancelAutoContinue('输入框已有用户输入');
    }
  };
  const onInputChange = (event) => {
    if (isOwnUiInputEvent(event)) return;
    cancelActiveSwitch('输入框出现用户输入');
    const input = findInput();
    if (!input) return;
    if (event.target === input || (event.target instanceof Node && input.contains(event.target))) {
      if (getInputText(input).length > 0 && autoContinuePending) {
        cancelAutoContinue('输入框已有用户输入');
      }
    }
  };
  const onManualSendKeydown = (event) => {
    const input = findInput();
    if (input && getInputText(input).length > 0 && autoContinuePending) {
      cancelAutoContinue('输入框已有用户输入');
    }
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || processing || autoContinueProgrammaticSend) return;
    if (!input) return;
    let promptText = getInputText(input);
    if (promptText.length === 0) return;
    const eventTarget = event.target;
    const insideInput = eventTarget === input || (eventTarget instanceof Node && input.contains(eventTarget));
    if (!insideInput) return;
    promptText = maybeAppendCallbackAnchor(input) || promptText;
    reportUserSubmit(promptText);
    reportSessionHint(true);
    clearAutoContinueStreakOnManualSend();
    captureAutoContinueBaseline();
  };
  const onManualSendClick = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const sendBtn = findSendButton();
    if (sendBtn && (target === sendBtn || sendBtn.contains(target))) {
      const input = findInput();
      let promptText = input ? getInputText(input) : '';
      if (input && promptText.length > 0 && !processing && !autoContinueProgrammaticSend) {
        promptText = maybeAppendCallbackAnchor(input) || promptText;
        reportUserSubmit(promptText);
        reportSessionHint(true);
        clearAutoContinueStreakOnManualSend();
        captureAutoContinueBaseline();
      }
    }
  };

  const onWindowResize = () => {
    layoutCornerOverlays();
    if (typeof applyBridgePanelPosition === 'function') applyBridgePanelPosition();
  };

  window.__t3GeminiBridgeCleanup = () => {
    if (activeSwitchResolve) {
      finishSwitchBar({ ok: true, action: 'cancelled', reason: '页面脚本重新注入' }, true);
    }
    if (pendingSwitchOperation) {
      showToast('页面脚本已更新，正在重新接管', 'warn');
      pendingSwitchOperation = null;
      pendingSwitchCancelled = true;
    }
    if (pendingCooldownTick) {
      clearInterval(pendingCooldownTick);
      pendingCooldownTick = null;
    }
    if (pendingIndicator) {
      pendingIndicator.remove();
      pendingIndicator = null;
    }
    if (switchBar) {
      switchBar.remove();
      switchBar = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    stopThemeObserver();
    if (autoContinuePollTimer) {
      clearInterval(autoContinuePollTimer);
      autoContinuePollTimer = null;
    }
    if (assistantStableTimer) {
      clearTimeout(assistantStableTimer);
      assistantStableTimer = null;
    }
    if (assistantMutationCheckTimer) {
      clearTimeout(assistantMutationCheckTimer);
      assistantMutationCheckTimer = null;
    }
    if (assistantBaselineRefreshTimer) {
      clearTimeout(assistantBaselineRefreshTimer);
      assistantBaselineRefreshTimer = null;
    }
    if (autoContinueFireTimer) {
      clearTimeout(autoContinueFireTimer);
      autoContinueFireTimer = null;
    }
    if (autoContinueCountdownTimer) {
      clearInterval(autoContinueCountdownTimer);
      autoContinueCountdownTimer = null;
    }
    if (sessionHintTimer) {
      clearTimeout(sessionHintTimer);
      sessionHintTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (observerTimer) {
      clearTimeout(observerTimer);
      observerTimer = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (panelRefreshResetTimer) {
      clearTimeout(panelRefreshResetTimer);
      panelRefreshResetTimer = null;
    }
    if (persistPanelTimer) {
      clearTimeout(persistPanelTimer);
      persistPanelTimer = null;
    }
    pendingPanelSettingsPatch = null;
    if (queuePollTimer) {
      clearInterval(queuePollTimer);
      queuePollTimer = null;
    }
    stopReverseDispatchDomWatcher();
    if (onMessageListener) {
      try { chrome.runtime.onMessage.removeListener(onMessageListener); } catch {}
      onMessageListener = null;
    }
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch {}
    window.removeEventListener('resize', onWindowResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('focus', onWindowFocus);
    window.removeEventListener('pageshow', onAutoContinueActivity);
    window.removeEventListener('online', onAutoContinueActivity);
    window.removeEventListener('popstate', onSpaNavigation);
    if (window.navigation?.removeEventListener) {
      window.navigation.removeEventListener('navigatesuccess', onSpaNavigation);
    }
    document.removeEventListener('keydown', onInputKeydown, true);
    document.removeEventListener('input', onInputChange, true);
    document.removeEventListener('keydown', onManualSendKeydown, true);
    document.removeEventListener('click', onManualSendClick, true);
    document.removeEventListener('keydown', userActivityTrustedHandler, true);
    document.removeEventListener('mousedown', userActivityTrustedHandler, true);
    document.removeEventListener('click', userActivityTrustedHandler, true);
    document.removeEventListener('wheel', userActivityWheelHandler, { capture: true, passive: true });
    document.removeEventListener('click', handlePendingActionClick, true);
    document.removeEventListener('click', onPendingQuickAction, true);
    document.removeEventListener('mousedown', swallowOwnUiTrustedEvent, true);
    document.removeEventListener('click', swallowOwnUiTrustedEvent, true);
    document.removeEventListener('keydown', swallowOwnUiTrustedEvent, true);
    document.removeEventListener('wheel', swallowOwnUiTrustedEvent, { capture: true, passive: true });
    window.removeEventListener('t3-gemini-location-change', onSpaNavigation);
    autoContinuePending = null;
    if (autoApproveScanTimer) {
      clearTimeout(autoApproveScanTimer);
      autoApproveScanTimer = null;
    }
    if (autoContinueBar) {
      autoContinueBar.remove();
      autoContinueBar = null;
    }
    removeQuickContinueButton();
    const toast = document.getElementById('t3-gemini-bridge-toast');
    if (toast) toast.remove();
    pendingQueue = [];
    processedEventIds.clear();
    queuedIds.clear();
    inFlightEventIds.clear();
    inFlightSendKeys.clear();
  };

  installHistoryHook();
  startObserver();
  startThemeObserver();
  window.addEventListener('resize', onWindowResize);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('pageshow', onAutoContinueActivity);
  window.addEventListener('online', onAutoContinueActivity);
  window.addEventListener('popstate', onSpaNavigation);
  window.addEventListener('t3-gemini-location-change', onSpaNavigation);
  if (window.navigation?.addEventListener) {
    window.navigation.addEventListener('navigatesuccess', onSpaNavigation);
  }
  document.addEventListener('keydown', onInputKeydown, true);
  document.addEventListener('input', onInputChange, true);
  document.addEventListener('keydown', onManualSendKeydown, true);
  document.addEventListener('click', onManualSendClick, true);
  document.addEventListener('keydown', userActivityTrustedHandler, true);
  document.addEventListener('mousedown', userActivityTrustedHandler, true);
  document.addEventListener('click', userActivityTrustedHandler, true);
  document.addEventListener('wheel', userActivityWheelHandler, { capture: true, passive: true });
  document.addEventListener('click', handlePendingActionClick, true);
  document.addEventListener('click', onPendingQuickAction, true);
  document.addEventListener('mousedown', swallowOwnUiTrustedEvent, true);
  document.addEventListener('click', swallowOwnUiTrustedEvent, true);
  document.addEventListener('keydown', swallowOwnUiTrustedEvent, true);
  document.addEventListener('wheel', swallowOwnUiTrustedEvent, { capture: true, passive: true });
  queuePollTimer = setInterval(() => {
    if (cleanupIfContextInvalidated()) return;
    if (pendingQueue.length > 0 && !processing) onDomActivity();
    if (autoApproveEnabled) scanAndClickAutoApprove();
  }, 2500);
  window.__t3GeminiBridgeObserver = observer;
  window.__t3GeminiBridgeIntervals = [autoContinuePollTimer, queuePollTimer].filter(Boolean);
  window.__t3GeminiBridgeMessageListener = onMessageListener;
  window.__t3GeminiBridgeInitialized = true;
  window.__t3GeminiBridgeBootCount = Number(window.__t3GeminiBridgeBootCount || 0) + 1;
  storageReady = restoreQueue();
  startAutoContinueWatcher();
  ensureQuickContinueButton();
  initialized = true;
  fetchPendingCallbacksFromBackground();
  reportLocationIfChanged();
  refreshBoundStateFromStorage();
  refreshBridgeStatusFromBackground();
  chrome.runtime.sendMessage({ target: 'background', type: 'get-settings' })
    .then((response) => {
      if (response?.ok && response.settings) {
        autoAppendChatAnchorEnabled = response.settings.autoAppendChatAnchor !== false;
        autoApproveEnabled = response.settings.autoApproveEnabled !== false;
        bridgePanelVisible = response.settings.bridgePanelVisible !== false;
        bridgePanelCollapsed = response.settings.bridgePanelCollapsed === true;
        bridgePanelPosition = response.settings.bridgePanelPosition || null;
        if (typeof syncBridgePanelVisibility === 'function') syncBridgePanelVisibility();
        if (typeof renderBridgePanel === 'function') renderBridgePanel();
        if (typeof applyBridgePanelPosition === 'function') applyBridgePanelPosition();
        if (autoApproveEnabled) scheduleAutoApproveScan(300);
        if (response.settings.busyGuardSettings) {
          currentGuardSettings = routeQueue?.normalizeBusyGuardSettings
            ? routeQueue.normalizeBusyGuardSettings(response.settings.busyGuardSettings)
            : response.settings.busyGuardSettings;
        }
      }
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.sendMessage({ target: 'background', type: 'content-ready', url: location.href }).catch(() => {});

})();
