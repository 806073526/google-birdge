(function initContentObserver(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) root.T3ContentObserverHelpers = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createContentObserverHelpers() {
  const DOCUMENT_POSITION_DISCONNECTED = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_DISCONNECTED : 1;
  const DOCUMENT_POSITION_PRECEDING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_PRECEDING : 2;
  const DOCUMENT_POSITION_FOLLOWING = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
  const MAX_PROCESSED_TURNS = 240;
  const STOP_ARIA_PATTERN = /^(?:stop(?:\s+(?:response|generating|generation|reply|answering|streaming))?|停止(?:回答|生成|回复|思考|输出)?|暂停(?:回答|生成)?)$/i;
  const STOP_TEST_ID_PATTERN = /^(?:stop|stop-button|stop-response|stop-generating|stop-generation)$/i;

  function normalizeText(value) {
    return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function stableWithinWindow(samples, now, windowMs = 800) {
    if (!Array.isArray(samples) || samples.length < 2) return false;
    const last = samples[samples.length - 1];
    const first = samples[0];
    if (!last || !first || typeof last.at !== 'number') return false;
    if (now - first.at < windowMs) return false;
    return last.signature === first.signature;
  }

  function isNewAssistantFingerprint(fingerprint, history, lastTriggered = '') {
    if (!fingerprint) return false;
    if (fingerprint === lastTriggered) return false;
    if (history && typeof history.has === 'function') return !history.has(fingerprint);
    return !Array.isArray(history) || !history.includes(fingerprint);
  }

  function selectMessageNodes(selectors, queryAll, isCandidate, minCount = 1) {
    return selectMessageNodesWithMeta(selectors, queryAll, isCandidate, minCount).nodes;
  }

  function selectMessageNodesWithMeta(selectors, queryAll, isCandidate, minCount = 1) {
    const minimum = Math.max(1, Number(minCount) || 1);
    for (const selector of selectors || []) {
      let nodes;
      try {
        nodes = queryAll(selector);
      } catch {
        continue;
      }
      const accepted = Array.from(nodes || []).filter(isCandidate);
      if (accepted.length >= minimum) return { nodes: accepted, selector };
    }
    return { nodes: [], selector: '' };
  }

  function countSelectorMatches(selectors, queryAll, isCandidate) {
    const rows = [];
    for (const selector of selectors || []) {
      let rawCount = 0;
      let visibleCount = 0;
      let acceptedCount = 0;
      try {
        const nodes = Array.from(queryAll(selector) || []);
        rawCount = nodes.length;
        for (const node of nodes) {
          try {
            if (typeof node?.getClientRects === 'function'
              && typeof node?.isConnected === 'boolean'
              && typeof getComputedStyle === 'function') {
              if (node.getClientRects().length > 0) {
                visibleCount += 1;
                if (!isCandidate || isCandidate(node)) acceptedCount += 1;
              }
              continue;
            }
          } catch {}
          visibleCount += 1;
          if (!isCandidate || isCandidate(node)) acceptedCount += 1;
        }
      } catch {}
      rows.push({ selector, rawCount, visibleCount, acceptedCount });
    }
    return rows;
  }

  function describeNodeChain(node, maxAncestors = 7) {
    const chain = [];
    let current = node;
    while (current && chain.length < maxAncestors) {
      const tagName = String(current.tagName || current.nodeName || '').toLowerCase();
      const id = typeof current.id === 'string' ? current.id : '';
      let className = '';
      if (typeof current.className === 'string') className = current.className;
      else if (current.className && typeof current.className.baseVal === 'string') className = current.className.baseVal;
      const compactClass = className.replace(/\s+/g, ' ').trim().slice(0, 160);
      if (tagName || id || compactClass) {
        chain.push({ tagName, id: id.slice(0, 100), className: compactClass });
      }
      current = current.parentElement || current.parentNode || null;
    }
    return chain;
  }

  function isConfirmationActionLabel(label, options = {}) {
    const text = normalizeText(label);
    if (!text) return false;
    const inDialog = options.inDialog === true;
    if (/^(批准|允许|授权|确认执行|确认操作|始终允许|仅此一次|拒绝|不允许|allow\s+once|allow\s+always|approve(?:\s+once)?|deny|reject)$/i.test(text)) {
      return true;
    }
    if (inDialog && /^(确认|取消|run|execute|ok|cancel)$/i.test(text)) return true;
    return false;
  }

  function isStopButtonDescriptor(options = {}) {
    const aria = normalizeText(options.ariaLabel);
    const testId = normalizeText(options.testId);
    const text = normalizeText(options.text);
    const className = typeof options.className === 'string' ? options.className : '';
    if (/stop-button/i.test(className)) return true;
    if (testId && STOP_TEST_ID_PATTERN.test(testId)) return true;
    if (aria && STOP_ARIA_PATTERN.test(aria)) return true;
    if (text && text.length <= 12 && STOP_ARIA_PATTERN.test(text)) return true;
    return false;
  }

  function isLatestAssistantTurnEligible(options = {}) {
    if (options.generating === true) return false;
    if (!options.latestFingerprint) return false;
    if (options.latestIsAfterLastUser === false) return false;
    if (options.latestIsOnLatestTurn === false) return false;
    if (options.latestIsHistorical === true) return false;
    if (options.latestIsBaselineNode === true && options.latestChangedSinceBaseline !== true) return false;
    if (options.sameNodeProcessedSameFingerprint === true) return false;
    if (options.sameTurnAlreadyProcessed === true) return false;
    if (options.alreadyProcessedNode === true) return false;
    if (options.latestNodeKey && options.lastNodeKey && options.latestNodeKey === options.lastNodeKey
      && options.latestFingerprint === options.lastEvaluatedFingerprint) return false;
    return true;
  }

  function isLatestAssistantAfterLastUser(latestTurn, lastUserTurn) {
    if (!latestTurn) return false;
    if (lastUserTurn === null || lastUserTurn === undefined || lastUserTurn === '') return true;
    const toIndex = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const latestIndex = toIndex(latestTurn);
    const userIndex = toIndex(lastUserTurn);
    if (latestIndex === null || userIndex === null) return true;
    return latestIndex > userIndex;
  }

  function isNodeAfterLastUser(latestNode, lastUserNode) {
    if (!latestNode) return false;
    if (!lastUserNode) return true;
    if (latestNode === lastUserNode) return false;
    if (typeof latestNode.contains === 'function' && latestNode.contains(lastUserNode)) return false;
    if (typeof lastUserNode.contains === 'function' && lastUserNode.contains(latestNode)) return false;
    if (typeof latestNode.compareDocumentPosition !== 'function') return true;
    const position = latestNode.compareDocumentPosition(lastUserNode);
    if (position === 0) return false;
    if (position & DOCUMENT_POSITION_DISCONNECTED) return false;
    // compareDocumentPosition returns where the argument (lastUserNode) is
    // relative to the receiver (latestNode). If the user node PRECEDES the
    // assistant node, the assistant comes after the user -> eligible.
    if (position & DOCUMENT_POSITION_PRECEDING) return true;
    if (position & DOCUMENT_POSITION_FOLLOWING) return false;
    return false;
  }

  function isStaleAssistantFallback(options = {}) {
    if (options.combinedWithPrevious === true) return true;
    if (options.latestIsHistorical === true) return true;
    if (options.generating === true && options.unstable === true) return true;
    return false;
  }

  function createAssistantTurnTracker(options = {}) {
    const maxTurns = Math.max(10, Number(options.maxProcessedTurns) || MAX_PROCESSED_TURNS);
    const nodeIds = new WeakMap();
    let nextNodeId = 1;
    let baselineNodes = new WeakSet();
    let baselineFingerprints = new WeakMap();
    let processedNodes = new WeakMap();
    let processedTurns = new Map();

    function getNodeIdentity(node) {
      if (!node || (typeof node !== 'object' && typeof node !== 'function')) return '';
      let id = nodeIds.get(node);
      if (!id) {
        id = `node-${nextNodeId++}`;
        nodeIds.set(node, id);
      }
      return id;
    }

    function getNodeKey(node) {
      if (!node) return '';
      const attr = (typeof node.id === 'string' && node.id)
        || (typeof node.getAttribute === 'function'
          && (node.getAttribute('data-model-response-turn-id')
            || node.getAttribute('data-message-id')
            || node.getAttribute('data-turn-id')
            || node.getAttribute('data-test-id')
            || ''))
        || '';
      return attr || getNodeIdentity(node);
    }

    function getTurnKey(lastUserNode, fingerprint) {
      if (!lastUserNode || !fingerprint) return '';
      return `${getNodeIdentity(lastUserNode)}:${fingerprint}`;
    }

    function captureBaseline(entries = []) {
      baselineNodes = new WeakSet();
      baselineFingerprints = new WeakMap();
      processedNodes = new WeakMap();
      processedTurns = new Map();
      for (const entry of entries || []) {
        if (!entry || !entry.node) continue;
        baselineNodes.add(entry.node);
        if (entry.fingerprint) baselineFingerprints.set(entry.node, String(entry.fingerprint));
      }
    }

    function checkCandidate(candidate = {}) {
      const node = candidate.node || null;
      const fingerprint = String(candidate.fingerprint || '');
      if (candidate.generating === true) return { eligible: false, reason: 'generating' };
      if (!node || !fingerprint) return { eligible: false, reason: 'missing-node-or-fingerprint' };
      if (candidate.isAfterLastUser === false) return { eligible: false, reason: 'before-last-user' };
      if (baselineNodes.has(node) && baselineFingerprints.get(node) === fingerprint) {
        return { eligible: false, reason: 'baseline-history' };
      }
      if (processedNodes.get(node) === fingerprint) {
        return { eligible: false, reason: 'same-node-same-fingerprint' };
      }
      if (candidate.lastUserNode) {
        const key = getTurnKey(candidate.lastUserNode, fingerprint);
        if (key && processedTurns.has(key)) {
          return { eligible: false, reason: 'same-turn-same-fingerprint' };
        }
      }
      return { eligible: true, reason: '' };
    }

    function markProcessed(node, fingerprint, lastUserNode) {
      if (!node || !fingerprint) return;
      const value = String(fingerprint);
      processedNodes.set(node, value);
      if (!lastUserNode) return;
      const key = getTurnKey(lastUserNode, value);
      if (!key) return;
      processedTurns.set(key, Date.now());
      while (processedTurns.size > maxTurns) {
        const oldest = processedTurns.keys().next().value;
        if (oldest === undefined) break;
        processedTurns.delete(oldest);
      }
    }

    function isBaselineNode(node) {
      return Boolean(node && baselineNodes.has(node));
    }

    function getBaselineFingerprint(node) {
      return node ? baselineFingerprints.get(node) || '' : '';
    }

    function isNodeProcessed(node, fingerprint) {
      return Boolean(node && processedNodes.get(node) === String(fingerprint || ''));
    }

    function clearProcessed() {
      processedNodes = new WeakMap();
      processedTurns = new Map();
    }

    return {
      captureBaseline,
      checkCandidate,
      markProcessed,
      getNodeIdentity,
      getNodeKey,
      isBaselineNode,
      getBaselineFingerprint,
      isNodeProcessed,
      clearProcessed
    };
  }

  return {
    normalizeText,
    stableWithinWindow,
    isNewAssistantFingerprint,
    selectMessageNodes,
    selectMessageNodesWithMeta,
    countSelectorMatches,
    describeNodeChain,
    isConfirmationActionLabel,
    isStopButtonDescriptor,
    isLatestAssistantTurnEligible,
    isLatestAssistantAfterLastUser,
    isNodeAfterLastUser,
    isStaleAssistantFallback,
    createAssistantTurnTracker
  };
});
