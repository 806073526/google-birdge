(function initFloatingPanelView(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3FloatingPanelView = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createFloatingPanelViewFactory() {
  const DEFAULT_IDS = {
    panelId: 't3-bridge-panel',
    headerId: 't3-bridge-panel-header',
    toggleId: 't3-bridge-panel-toggle',
    bodyId: 't3-bridge-panel-body',
    actionsId: 't3-bridge-panel-actions',
    metricsId: 't3-bridge-panel-metrics',
    feedId: 't3-bridge-panel-feed',
    approveToggleId: 't3-bridge-panel-approve-toggle',
    refreshId: 't3-bridge-panel-refresh'
  };

  function buildPanelStyles() {
    return `
      :host {
        all: initial;
        position: fixed;
        z-index: 2147483645;
        font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        box-sizing: border-box;
      }
      *, *::before, *::after {
        box-sizing: border-box;
      }
      .t3-panel {
        display: flex;
        flex-direction: column;
        border-radius: 12px;
        border: 1px solid var(--t3-panel-border);
        background: var(--t3-panel-bg);
        color: var(--t3-panel-text);
        box-shadow: var(--t3-shadow);
        backdrop-filter: blur(12px);
        font: 12px/1.4 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        max-height: calc(100vh - 24px);
        width: 304px;
        min-width: 304px;
        user-select: none;
      }
      .t3-panel.collapsed {
        width: auto;
        min-width: 196px;
      }
      .t3-header {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 8px;
        min-height: 34px;
        cursor: grab;
        user-select: none;
      }
      .t3-header.dragging {
        cursor: grabbing;
      }
      .t3-title-wrap {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 1;
        min-width: 0;
      }
      .t3-title {
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.2px;
        flex: none;
      }
      .t3-badge {
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--t3-muted-text);
      }
      .t3-badge.warn {
        color: #f59e0b;
      }
      .t3-badge.error {
        color: #ef4444;
      }
      .t3-btn {
        height: 22px;
        padding: 0 7px;
        border-radius: 6px;
        border: 1px solid var(--t3-panel-border);
        background: var(--t3-btn-bg);
        color: var(--t3-btn-text);
        font: 11px/1 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        cursor: pointer;
        flex: none;
        transition: background-color 0.15s ease, border-color 0.15s ease;
      }
      .t3-btn:hover {
        background: var(--t3-btn-hover-bg);
      }
      .t3-btn-icon {
        width: 22px;
        padding: 0;
        font-size: 12px;
        color: var(--t3-muted-text);
      }
      .t3-btn-pill {
        height: 26px;
        padding: 0 8px;
        border-radius: 999px;
      }
      .t3-btn-compact {
        height: 22px;
        padding: 0 6px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 600;
      }
      .t3-btn.approve-on {
        background: var(--t3-approve-on-bg);
        border-color: rgba(34, 197, 94, 0.45);
        color: var(--t3-approve-on-text);
      }
      .t3-btn.approve-on:hover {
        background: var(--t3-approve-on-hover-bg);
      }
      .t3-body {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 8px;
        border-top: 1px solid var(--t3-header-border);
        overflow: hidden;
      }
      .t3-panel.collapsed .t3-body {
        display: none;
      }
      .t3-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
      }
      .t3-metrics {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .t3-metric-card {
        padding: 6px 8px;
        border-radius: 8px;
        background: var(--t3-card-bg);
        border: 1px solid var(--t3-card-border);
        min-width: 0;
      }
      .t3-metric-label {
        font-size: 10px;
        line-height: 1.3;
        color: var(--t3-muted-text);
        margin-bottom: 2px;
      }
      .t3-metric-value {
        font-size: 11px;
        line-height: 1.35;
        font-weight: 600;
        color: var(--t3-panel-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        user-select: text;
        -webkit-user-select: text;
        cursor: text;
      }
      .t3-metric-sub {
        font-size: 10px;
        line-height: 1.3;
        color: var(--t3-muted-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        margin-top: 2px;
        user-select: text;
        -webkit-user-select: text;
        cursor: text;
      }
      .t3-metric-sub.error {
        color: #ef4444;
      }
      .t3-metric-sub.warn {
        color: #f59e0b;
      }
      .t3-feed-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-top: 2px;
      }
      .t3-feed-tabs {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
      }
      .t3-tab {
        height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        border: 1px solid var(--t3-card-border);
        background: transparent;
        color: var(--t3-muted-text);
        font: 11px/1 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        font-weight: 600;
        cursor: pointer;
        transition: background-color 0.15s ease, border-color 0.15s ease;
      }
      .t3-tab:hover:not(.active) {
        background: var(--t3-btn-hover-bg);
      }
      .t3-tab.active {
        border-color: var(--t3-tab-active-text);
        background: var(--t3-tab-active-bg);
        color: var(--t3-tab-active-text);
      }
      .t3-feed {
        display: flex;
        flex-direction: column;
        gap: 5px;
        max-height: 240px;
        overflow-y: auto;
        padding-right: 2px;
        user-select: text;
        -webkit-user-select: text;
      }
      .t3-feed-section-header {
        font-size: 10px;
        font-weight: 700;
        color: var(--t3-muted-text);
        margin-top: 2px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        user-select: none;
      }
      .t3-feed-empty {
        font-size: 11px;
        line-height: 1.4;
        color: var(--t3-muted-text);
        padding: 4px 2px;
      }
      .t3-feed-row {
        padding: 6px 8px;
        border-radius: 8px;
        background: var(--t3-card-bg);
        border: 1px solid var(--t3-card-border);
        display: flex;
        flex-direction: column;
        gap: 2px;
        user-select: text;
        -webkit-user-select: text;
        cursor: text;
      }
      .t3-feed-top {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .t3-feed-tag {
        font-size: 10px;
        line-height: 1.2;
        font-weight: 600;
        padding: 1px 5px;
        border-radius: 999px;
        flex: none;
        user-select: none;
      }
      .t3-feed-title {
        font-size: 11px;
        font-weight: 600;
        color: var(--t3-panel-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex: 1;
        min-width: 0;
        user-select: text;
        -webkit-user-select: text;
      }
      .t3-feed-time {
        font-size: 10px;
        color: var(--t3-muted-text);
        flex: none;
        user-select: none;
      }
      .t3-feed-detail {
        font-size: 11px;
        line-height: 1.35;
        color: var(--t3-muted-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        user-select: text;
        -webkit-user-select: text;
      }
    `;
  }

  function toneToColor(tone) {
    if (tone === 'error') return '#ef4444';
    if (tone === 'warn') return '#f59e0b';
    if (tone === 'success') return '#22c55e';
    return '#3b82f6';
  }

  function buildFeedSignature(feedTab, categorized) {
    const serialize = (list) => (Array.isArray(list) ? list : [])
      .map((item) => `${item.id}|${item.tag}|${item.status}|${item.time}|${item.title}|${item.detail}|${item.tone}`)
      .join(';;');
    return `${feedTab}##${serialize(categorized?.client)}##${serialize(categorized?.callback)}`;
  }

  function createFloatingPanelView({
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    core = typeof globalThis !== 'undefined' ? globalThis.T3FloatingPanelCore : null,
    ids = {},
    handlers = {}
  } = {}) {
    if (!doc) return null;
    const cfg = { ...DEFAULT_IDS, ...ids };
    const host = doc.createElement('div');
    host.id = cfg.panelId;
    host.setAttribute('data-t3-own-ui', '1');
    host.style.cssText = [
      'position:fixed',
      `top:${core?.DEFAULT_PANEL_TOP ?? 84}px`,
      `right:${core?.DEFAULT_PANEL_RIGHT ?? 16}px`,
      'z-index:2147483645'
    ].join(';');

    const shadow = typeof host.attachShadow === 'function'
      ? host.attachShadow({ mode: 'open' })
      : null;
    const renderRoot = shadow || host;

    const styleEl = doc.createElement('style');
    styleEl.textContent = buildPanelStyles();
    renderRoot.appendChild(styleEl);

    const panel = doc.createElement('div');
    panel.className = 't3-panel';
    panel.setAttribute('data-t3-own-ui', '1');

    const header = doc.createElement('div');
    header.id = cfg.headerId;
    header.className = 't3-header';
    header.setAttribute('data-t3-own-ui', '1');
    header.title = '按住拖动面板位置，双击恢复默认位置';

    const statusDotSlot = shadow ? doc.createElement('slot') : doc.createElement('span');
    if (shadow) statusDotSlot.setAttribute('name', 'status-dot');
    else statusDotSlot.setAttribute('data-slot-fallback', 'status-dot');

    const titleWrap = doc.createElement('div');
    titleWrap.className = 't3-title-wrap';
    const titleEl = doc.createElement('span');
    titleEl.className = 't3-title';
    titleEl.textContent = 'Bridge';
    const badgeEl = doc.createElement('span');
    badgeEl.className = 't3-badge';
    titleWrap.appendChild(titleEl);
    titleWrap.appendChild(badgeEl);

    // Compact quick-approve button in header so collapsed state retains direct action + status
    const headerApproveBtn = doc.createElement('button');
    headerApproveBtn.type = 'button';
    headerApproveBtn.className = 't3-btn t3-btn-compact';
    headerApproveBtn.title = '一键切换是否自动同意页面允许/确认按钮';
    headerApproveBtn.setAttribute('data-t3-own-ui', '1');
    headerApproveBtn.addEventListener('click', (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      handlers.onToggleApprove?.();
    });

    const refreshBtn = doc.createElement('button');
    refreshBtn.id = cfg.refreshId;
    refreshBtn.type = 'button';
    refreshBtn.className = 't3-btn t3-btn-icon';
    refreshBtn.textContent = '↻';
    refreshBtn.title = '刷新状态与信息流';
    refreshBtn.setAttribute('data-t3-own-ui', '1');
    refreshBtn.addEventListener('click', (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      handlers.onRefresh?.(refreshBtn);
    });

    const toggleBtn = doc.createElement('button');
    toggleBtn.id = cfg.toggleId;
    toggleBtn.type = 'button';
    toggleBtn.className = 't3-btn';
    toggleBtn.setAttribute('data-t3-own-ui', '1');
    toggleBtn.addEventListener('click', (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      handlers.onToggleCollapse?.();
    });

    header.addEventListener('dblclick', (event) => {
      if (event?.target?.closest?.('button')) return;
      event?.preventDefault?.();
      handlers.onResetPosition?.();
    });

    // Bubble-phase stopPropagation on host so panel interactions never leak to page listeners
    const stopBubble = (event) => {
      event?.stopPropagation?.();
    };
    const bubbleEvents = ['mousedown', 'pointerdown', 'click', 'keydown', 'wheel'];
    for (const evtName of bubbleEvents) {
      host.addEventListener(evtName, stopBubble, false);
    }

    // Dragging with Pointer Events + mouse fallback + window.blur safeguard
    let dragState = null;
    const onDragMove = (event) => {
      if (!dragState) return;
      if (dragState.pointerId !== null && event.pointerId !== undefined && event.pointerId !== dragState.pointerId) {
        return;
      }
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      if (!dragState.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      dragState.moved = true;
      const clamped = core?.clampPanelPosition
        ? core.clampPanelPosition(
            dragState.origLeft + dx,
            dragState.origTop + dy,
            dragState.width,
            dragState.height,
            win?.innerWidth || 1280,
            win?.innerHeight || 800
          )
        : { left: Math.round(dragState.origLeft + dx), top: Math.round(dragState.origTop + dy) };
      dragState.lastPos = clamped;
      host.style.left = `${clamped.left}px`;
      host.style.top = `${clamped.top}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      handlers.onDragMove?.(clamped);
    };

    const detachDragListeners = () => {
      if (!win) return;
      win.removeEventListener('pointermove', onDragMove, true);
      win.removeEventListener('pointerup', onDragEnd, true);
      win.removeEventListener('pointercancel', onDragEnd, true);
      win.removeEventListener('mousemove', onDragMove, true);
      win.removeEventListener('mouseup', onDragEnd, true);
      win.removeEventListener('blur', onDragEnd);
    };

    const onDragEnd = () => {
      if (!dragState) return;
      const { moved, lastPos, pointerId } = dragState;
      dragState = null;
      header.classList?.remove?.('dragging');
      if (pointerId !== null && typeof header.releasePointerCapture === 'function') {
        try { header.releasePointerCapture(pointerId); } catch {}
      }
      detachDragListeners();
      if (moved && lastPos) {
        handlers.onDragEnd?.(lastPos);
      }
    };

    const startDrag = (event, isPointer) => {
      if (event.button !== undefined && event.button !== 0) return;
      if (event?.target?.closest?.('button')) return;
      if (dragState) return;
      const rect = host.getBoundingClientRect?.();
      if (!rect) return;
      event.preventDefault?.();
      dragState = {
        pointerId: isPointer && event.pointerId !== undefined ? event.pointerId : null,
        startX: event.clientX,
        startY: event.clientY,
        origLeft: rect.left,
        origTop: rect.top,
        width: rect.width || 304,
        height: rect.height || 40,
        moved: false,
        lastPos: null
      };
      header.classList?.add?.('dragging');
      if (dragState.pointerId !== null && typeof header.setPointerCapture === 'function') {
        try { header.setPointerCapture(dragState.pointerId); } catch {}
      }
      if (win) {
        if (isPointer) {
          win.addEventListener('pointermove', onDragMove, true);
          win.addEventListener('pointerup', onDragEnd, true);
          win.addEventListener('pointercancel', onDragEnd, true);
        } else {
          win.addEventListener('mousemove', onDragMove, true);
          win.addEventListener('mouseup', onDragEnd, true);
        }
        win.addEventListener('blur', onDragEnd);
      }
    };

    const supportsPointer = typeof win !== 'undefined' && win && 'PointerEvent' in win;
    const onPointerDown = (event) => startDrag(event, true);
    const onMouseDown = (event) => startDrag(event, false);
    if (supportsPointer) {
      header.addEventListener('pointerdown', onPointerDown);
    } else {
      header.addEventListener('mousedown', onMouseDown);
    }

    header.appendChild(statusDotSlot);
    header.appendChild(titleWrap);
    header.appendChild(headerApproveBtn);
    header.appendChild(refreshBtn);
    header.appendChild(toggleBtn);

    const body = doc.createElement('div');
    body.id = cfg.bodyId;
    body.className = 't3-body';
    body.setAttribute('data-t3-own-ui', '1');

    const actions = doc.createElement('div');
    actions.id = cfg.actionsId;
    actions.className = 't3-actions';
    actions.setAttribute('data-t3-own-ui', '1');

    const quickActionsSlot = shadow ? doc.createElement('slot') : doc.createElement('span');
    if (shadow) quickActionsSlot.setAttribute('name', 'quick-actions');
    else quickActionsSlot.setAttribute('data-slot-fallback', 'quick-actions');

    const approveBtn = doc.createElement('button');
    approveBtn.id = cfg.approveToggleId;
    approveBtn.type = 'button';
    approveBtn.className = 't3-btn t3-btn-pill';
    approveBtn.title = '一键切换是否自动同意页面允许/确认按钮';
    approveBtn.setAttribute('data-t3-own-ui', '1');
    approveBtn.addEventListener('click', (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      handlers.onToggleApprove?.();
    });

    actions.appendChild(quickActionsSlot);
    actions.appendChild(approveBtn);

    const metrics = doc.createElement('div');
    metrics.id = cfg.metricsId;
    metrics.className = 't3-metrics';
    metrics.setAttribute('data-t3-own-ui', '1');

    // Pre-create 4 metric cards for in-place text updates
    const metricCards = [];
    for (let i = 0; i < 4; i += 1) {
      const card = doc.createElement('div');
      card.className = 't3-metric-card';
      card.setAttribute('data-t3-own-ui', '1');
      const labelEl = doc.createElement('div');
      labelEl.className = 't3-metric-label';
      const valEl = doc.createElement('div');
      valEl.className = 't3-metric-value';
      const subEl = doc.createElement('div');
      subEl.className = 't3-metric-sub';
      subEl.style.display = 'none';
      card.appendChild(labelEl);
      card.appendChild(valEl);
      card.appendChild(subEl);
      metrics.appendChild(card);
      metricCards.push({ card, labelEl, valEl, subEl });
    }

    const feedHeader = doc.createElement('div');
    feedHeader.className = 't3-feed-header';
    const feedTabs = doc.createElement('div');
    feedTabs.className = 't3-feed-tabs';
    feedTabs.setAttribute('data-t3-own-ui', '1');

    // Pre-create 3 tab buttons for in-place updates
    const tabDefs = [
      { id: 'all', label: '全部' },
      { id: 'client', label: '客户端 (0)' },
      { id: 'callback', label: '回调 (0)' }
    ];
    const tabButtons = {};
    for (const def of tabDefs) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 't3-tab';
      btn.setAttribute('data-t3-own-ui', '1');
      btn.setAttribute('data-tab-id', def.id);
      btn.textContent = def.label;
      btn.addEventListener('click', (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        handlers.onSelectFeedTab?.(def.id);
      });
      feedTabs.appendChild(btn);
      tabButtons[def.id] = btn;
    }
    feedHeader.appendChild(feedTabs);

    const feed = doc.createElement('div');
    feed.id = cfg.feedId;
    feed.className = 't3-feed';
    feed.setAttribute('data-t3-own-ui', '1');

    body.appendChild(actions);
    body.appendChild(metrics);
    body.appendChild(feedHeader);
    body.appendChild(feed);

    panel.appendChild(header);
    panel.appendChild(body);
    renderRoot.appendChild(panel);

    let lastThemeKey = '';
    let lastVisible = null;
    let lastCollapsed = null;
    let lastHeaderKey = '';
    let lastMetricsKey = '';
    let lastTabsKey = '';
    let lastFeedKey = '';
    let feedRenderCount = 0;

    function applyThemeVars(dark, theme) {
      const setVar = (name, value) => {
        if (typeof panel.style?.setProperty === 'function') {
          panel.style.setProperty(name, value);
        } else if (panel.style) {
          panel.style[name] = value;
        }
      };
      setVar('--t3-panel-bg', theme.panelBg);
      setVar('--t3-panel-border', theme.panelBorder);
      setVar('--t3-panel-text', theme.panelText);
      setVar('--t3-muted-text', theme.mutedText);
      setVar('--t3-card-bg', theme.cardBg);
      setVar('--t3-card-border', theme.cardBorder);
      setVar('--t3-header-border', theme.headerBorder);
      setVar('--t3-btn-bg', theme.btnBg);
      setVar('--t3-btn-hover-bg', theme.btnHoverBg);
      setVar('--t3-btn-text', theme.btnText);
      setVar('--t3-tab-active-bg', theme.tabActiveBg);
      setVar('--t3-tab-active-text', theme.tabActiveText);
      setVar('--t3-shadow', theme.shadow);
      setVar('--t3-approve-on-bg', dark ? 'rgba(22, 163, 74, 0.24)' : 'rgba(22, 163, 74, 0.12)');
      setVar('--t3-approve-on-hover-bg', dark ? 'rgba(22, 163, 74, 0.34)' : 'rgba(22, 163, 74, 0.2)');
      setVar('--t3-approve-on-text', dark ? '#86efac' : '#15803d');
    }

    function appendFeedSection(container, title, items, emptyText) {
      const sectionHeader = doc.createElement('div');
      sectionHeader.className = 't3-feed-section-header';
      sectionHeader.setAttribute('data-t3-own-ui', '1');
      const leftLabel = doc.createElement('span');
      leftLabel.textContent = title;
      const countLabel = doc.createElement('span');
      countLabel.textContent = `${items.length}`;
      sectionHeader.appendChild(leftLabel);
      sectionHeader.appendChild(countLabel);
      container.appendChild(sectionHeader);

      if (items.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 't3-feed-empty';
        empty.textContent = emptyText;
        container.appendChild(empty);
        return;
      }

      for (const item of items) {
        const row = doc.createElement('div');
        row.className = 't3-feed-row';
        row.setAttribute('data-t3-own-ui', '1');
        row.setAttribute('data-feed-id', item.id || '');
        const top = doc.createElement('div');
        top.className = 't3-feed-top';
        const tagEl = doc.createElement('span');
        tagEl.className = 't3-feed-tag';
        const tagColor = toneToColor(item.tone);
        tagEl.textContent = item.tag;
        tagEl.style.background = `${tagColor}22`;
        tagEl.style.color = tagColor;
        const titleNode = doc.createElement('span');
        titleNode.className = 't3-feed-title';
        titleNode.textContent = item.title || item.status || '事件';
        titleNode.title = item.title || '';
        const timeEl = doc.createElement('span');
        timeEl.className = 't3-feed-time';
        timeEl.textContent = item.time || '';
        top.appendChild(tagEl);
        top.appendChild(titleNode);
        top.appendChild(timeEl);
        row.appendChild(top);
        if (item.detail) {
          const detailEl = doc.createElement('div');
          detailEl.className = 't3-feed-detail';
          detailEl.textContent = item.detail;
          detailEl.title = item.detail;
          row.appendChild(detailEl);
        }
        container.appendChild(row);
      }
    }

    function dockStatusDot(statusWrap) {
      if (!statusWrap) return;
      if (shadow) {
        statusWrap.setAttribute('slot', 'status-dot');
        if (statusWrap.parentElement !== host) {
          host.appendChild(statusWrap);
        }
      } else if (statusWrap.parentElement !== statusDotSlot) {
        statusDotSlot.appendChild(statusWrap);
      }
    }

    function dockQuickActions(group) {
      if (!group) return;
      group.style.position = 'static';
      group.style.right = 'auto';
      group.style.bottom = 'auto';
      group.style.top = 'auto';
      group.style.zIndex = 'auto';
      if (shadow) {
        group.setAttribute('slot', 'quick-actions');
        if (group.parentElement !== host) {
          host.appendChild(group);
        }
      } else if (group.parentElement !== quickActionsSlot) {
        quickActionsSlot.appendChild(group);
      }
    }

    function render(state = {}) {
      const visible = state.visible !== false;
      const collapsed = state.collapsed === true;
      const dark = Boolean(state.dark);
      const autoApproveEnabled = state.autoApproveEnabled !== false;
      const layoutChanged = lastVisible !== visible || lastCollapsed !== collapsed;
      lastVisible = visible;
      lastCollapsed = collapsed;

      if (!visible) {
        host.style.display = 'none';
        return { layoutChanged, feedUpdated: false, metricsUpdated: false };
      }
      host.style.display = '';

      const themeKey = dark ? 'dark' : 'light';
      if (themeKey !== lastThemeKey && core?.buildPanelTheme) {
        lastThemeKey = themeKey;
        applyThemeVars(dark, core.buildPanelTheme(dark));
      }

      const channel = state.channel || (core?.describeSseChannelState
        ? core.describeSseChannelState(state.sseStatus)
        : { state: 'disconnected', label: '未连接', tone: 'error', message: '' });

      const badgeText = String(state.badgeText || '');
      const headerKey = `${collapsed}|${badgeText}|${channel.state}|${channel.message}|${autoApproveEnabled}`;
      if (headerKey !== lastHeaderKey) {
        lastHeaderKey = headerKey;
        panel.className = collapsed ? 't3-panel collapsed' : 't3-panel';
        badgeEl.textContent = badgeText;
        badgeEl.title = channel.message ? `${channel.label}：${channel.message}` : badgeText;
        badgeEl.className = channel.state === 'connected'
          ? 't3-badge'
          : (channel.state === 'disconnected' ? 't3-badge error' : 't3-badge warn');
        toggleBtn.textContent = collapsed ? '展开 ▾' : '收起 ▴';
        toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

        headerApproveBtn.textContent = autoApproveEnabled ? '同意:开' : '同意:关';
        headerApproveBtn.className = autoApproveEnabled
          ? 't3-btn t3-btn-compact approve-on'
          : 't3-btn t3-btn-compact';
        headerApproveBtn.style.display = collapsed ? '' : 'none';

        approveBtn.textContent = autoApproveEnabled ? '自动同意: 开' : '自动同意: 关';
        approveBtn.className = autoApproveEnabled
          ? 't3-btn t3-btn-pill approve-on'
          : 't3-btn t3-btn-pill';
      }

      if (collapsed) {
        return { layoutChanged, feedUpdated: false, metricsUpdated: false };
      }

      const modeLabel = state.modeLabel || '半自动';
      const shortChat = state.shortChat || '未进入';
      const boundLabel = state.bound ? '已绑定' : '活跃同步';
      const runningCount = Number(state.runningCount) || 0;
      const geminiWebRunning = Number(state.geminiWebRunning) || 0;
      const geminiWebQueued = Number(state.geminiWebQueued) || 0;
      const pendingCount = Number(state.pendingCount) || 0;
      const streak = Number(state.streak) || 0;
      const maxStreak = Number(state.maxStreak) || 2000;
      const sseDetail = channel.state !== 'connected' ? channel.message : '';

      const cards = [
        {
          k: '通道 / 模式',
          v: `${channel.label} · ${modeLabel}`,
          sub: sseDetail,
          subTone: channel.tone,
          title: channel.message ? `${channel.label} · ${modeLabel}（${channel.message}）` : `${channel.label} · ${modeLabel}`
        },
        {
          k: '当前会话',
          v: `${shortChat} · ${boundLabel}`,
          sub: '',
          subTone: '',
          title: `${shortChat} · ${boundLabel}`
        },
        {
          k: '后台任务',
          v: `运行 ${runningCount} · 反向 ${geminiWebRunning}/${geminiWebQueued} · 待回 ${pendingCount}`,
          sub: '',
          subTone: '',
          title: `运行 ${runningCount} · 反向 ${geminiWebRunning}/${geminiWebQueued} · 待回 ${pendingCount}`
        },
        {
          k: '续跑计数',
          v: `${streak} / ${maxStreak}`,
          sub: '',
          subTone: '',
          title: `${streak} / ${maxStreak}`
        }
      ];

      const metricsKey = cards.map((c) => `${c.k}|${c.v}|${c.sub}|${c.subTone}`).join(';;');
      let metricsUpdated = false;
      if (metricsKey !== lastMetricsKey) {
        lastMetricsKey = metricsKey;
        metricsUpdated = true;
        for (let i = 0; i < cards.length; i += 1) {
          const slot = metricCards[i];
          const card = cards[i];
          slot.labelEl.textContent = card.k;
          slot.valEl.textContent = card.v;
          slot.valEl.title = card.title;
          if (card.sub) {
            slot.subEl.textContent = card.sub;
            slot.subEl.title = card.sub;
            slot.subEl.className = card.subTone ? `t3-metric-sub ${card.subTone}` : 't3-metric-sub';
            slot.subEl.style.display = '';
          } else {
            slot.subEl.textContent = '';
            slot.subEl.style.display = 'none';
          }
        }
      }

      const feedTab = state.feedTab || 'all';
      const categorized = state.categorized || { client: [], callback: [], clientTotal: 0, callbackTotal: 0 };
      const tabsKey = `${feedTab}|${categorized.clientTotal}|${categorized.callbackTotal}`;
      if (tabsKey !== lastTabsKey) {
        lastTabsKey = tabsKey;
        tabButtons.all.textContent = '全部';
        tabButtons.client.textContent = `客户端 (${categorized.clientTotal})`;
        tabButtons.callback.textContent = `回调 (${categorized.callbackTotal})`;
        for (const id of ['all', 'client', 'callback']) {
          tabButtons[id].className = feedTab === id ? 't3-tab active' : 't3-tab';
        }
      }

      const feedKey = buildFeedSignature(feedTab, categorized);
      let feedUpdated = false;
      if (feedKey !== lastFeedKey) {
        lastFeedKey = feedKey;
        feedUpdated = true;
        feedRenderCount += 1;
        const prevScrollTop = Number(feed.scrollTop) || 0;
        const frag = typeof doc.createDocumentFragment === 'function'
          ? doc.createDocumentFragment()
          : null;
        const targetContainer = frag || feed;
        if (!frag) {
          feed.innerHTML = '';
        }
        if (feedTab === 'all' || feedTab === 'client') {
          appendFeedSection(
            targetContainer,
            '客户端情况',
            categorized.client || [],
            '本机客户端当前空闲，无运行中任务'
          );
        }
        if (feedTab === 'all' || feedTab === 'callback') {
          appendFeedSection(
            targetContainer,
            '回调情况',
            categorized.callback || [],
            '暂无待回调或最近回调记录'
          );
        }
        if (frag) {
          if (typeof feed.replaceChildren === 'function') {
            feed.replaceChildren(frag);
          } else {
            feed.innerHTML = '';
            feed.appendChild(frag);
          }
        }
        if (prevScrollTop > 0) {
          feed.scrollTop = prevScrollTop;
        }
      }

      return { layoutChanged, feedUpdated, metricsUpdated };
    }

    function destroy() {
      detachDragListeners();
      if (supportsPointer) {
        header.removeEventListener('pointerdown', onPointerDown);
      } else {
        header.removeEventListener('mousedown', onMouseDown);
      }
      for (const evtName of bubbleEvents) {
        host.removeEventListener(evtName, stopBubble, false);
      }
      dragState = null;
      try { host.remove?.(); } catch {}
    }

    return {
      host,
      shadow,
      panel,
      header,
      body,
      feed,
      refreshBtn,
      toggleBtn,
      approveBtn,
      headerApproveBtn,
      tabButtons,
      dockStatusDot,
      dockQuickActions,
      render,
      destroy,
      getFeedRenderCount: () => feedRenderCount
    };
  }

  return {
    DEFAULT_IDS,
    buildPanelStyles,
    buildFeedSignature,
    createFloatingPanelView
  };
});
