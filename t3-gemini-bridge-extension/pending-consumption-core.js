(function initPendingConsumption(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3PendingConsumption = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createPendingConsumption() {
  const MAX_CONSUMED_KEYS = 2000;

  function normalizeToolName(toolName) {
    return String(toolName ?? '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^@+/, '')
      .trim();
  }

  function applyMentionPrefix(toolName, bodyText) {
    const name = normalizeToolName(toolName);
    const body = String(bodyText ?? '').replace(/^\s+/, '');
    if (!name || !body) return body;
    const prefix = `@${name}`;
    const rest = body.slice(prefix.length);
    if (body.startsWith(prefix) && (!rest || /^\s/.test(rest))) return body;
    return `${prefix} ${body}`;
  }

  function normalizeGeminiChatUrl(value) {
    let parsed;
    try {
      parsed = new URL(String(value || ''));
    } catch {
      return '';
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return '';
    const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/i.exec(parsed.pathname);
    if (!match) return '';
    let chatId = match[1];
    try {
      chatId = decodeURIComponent(chatId);
    } catch {
      // Keep the raw segment when it is not valid percent-encoding.
    }
    return `https://gemini.google.com/app/${encodeURIComponent(chatId)}`;
  }

  function isTargetChatMatch(targetChatUrl, currentUrl) {
    const target = normalizeGeminiChatUrl(targetChatUrl);
    const current = normalizeGeminiChatUrl(currentUrl);
    return Boolean(target && current && target === current);
  }

  function normalizeVisibleDraftText(inputText) {
    return String(inputText ?? '')
      .replace(/[\uFEFF\u200B-\u200F\u2060-\u206F]/g, '')
      .replace(/\u00a0/g, ' ')
      .trim();
  }

  function hasBlockingDraftText(inputText) {
    return normalizeVisibleDraftText(inputText).length > 0;
  }

  function isLocalTestPending(item) {
    return String(item?.threadId || item?.event?.threadId || '') === 'local-test';
  }

  function pendingConsumeKeys(item) {
    if (!item || typeof item !== 'object') return [];
    const keys = [];
    if (item.id) keys.push(`id::${String(item.id)}`);
    if (item.threadId || item.runId) {
      const threadId = String(item.threadId || '');
      const runId = item.runId ? String(item.runId) : '';
      const eventId = item.payload?.event?.eventId || item.eventId || '';
      if (runId) keys.push(`run::${threadId}::${runId}`);
      else if (eventId) keys.push(`event::${threadId}::${eventId}`);
    }
    return keys;
  }

  function isConsumed(consumedKeys, item) {
    const raw = consumedKeys instanceof Set
      ? consumedKeys
      : new Set(Array.isArray(consumedKeys) ? consumedKeys : []);
    const keys = pendingConsumeKeys(item);
    if (keys.length === 0) return false;
    return keys.some((key) => raw.has(key));
  }

  function normalizeConsumedKeys(consumedKeys, maxKeys = MAX_CONSUMED_KEYS) {
    const source = consumedKeys instanceof Set
      ? Array.from(consumedKeys)
      : (Array.isArray(consumedKeys) ? consumedKeys : []);
    const limit = Math.max(1, Number(maxKeys) || MAX_CONSUMED_KEYS);
    return source.map((key) => String(key || '')).filter(Boolean).slice(0, limit);
  }

  function addConsumedKeys(consumedKeys, item) {
    const keys = pendingConsumeKeys(item);
    const existing = normalizeConsumedKeys(consumedKeys, MAX_CONSUMED_KEYS);
    const merged = [...keys, ...existing.filter((key) => !keys.includes(key))];
    return Array.from(new Set(merged)).slice(0, MAX_CONSUMED_KEYS);
  }

  function samePendingIdentity(left, right) {
    if (!left || !right) return false;
    if (left.id && right.id && String(left.id) === String(right.id)) return true;
    const leftRun = String(left.runId || '');
    const rightRun = String(right.runId || '');
    if (leftRun && rightRun) {
      return String(left.threadId || '') === String(right.threadId || '') && leftRun === rightRun;
    }
    const leftEvent = left.payload?.event?.eventId || left.eventId || '';
    const rightEvent = right.payload?.event?.eventId || right.eventId || '';
    return Boolean(
      leftEvent && rightEvent
      && String(left.threadId || '') === String(right.threadId || '')
      && String(leftEvent) === String(rightEvent)
    );
  }

  function isInFlight(item) {
    return Boolean(Number(item?.inFlightAt) > 0);
  }

  function claimPendingCallback(list, target, now = Date.now()) {
    if (!Array.isArray(list)) return { claimed: false, reason: 'missing-list', list: [], item: null };
    const index = list.findIndex((entry) => samePendingIdentity(entry, target));
    if (index < 0) return { claimed: false, reason: 'missing', list, item: null };
    const existing = list[index];
    if (isInFlight(existing)) {
      return { claimed: false, reason: 'in-flight', list, item: existing };
    }
    const claimedItem = {
      ...existing,
      inFlightAt: now,
      inFlightToken: `${now}-${Math.random().toString(36).slice(2, 8)}`
    };
    const next = list.map((entry, entryIndex) => (entryIndex === index ? claimedItem : entry));
    return { claimed: true, reason: 'claimed', list: next, item: claimedItem };
  }

  function finalizeStalePendingClaims(list, consumedKeys) {
    const safeList = Array.isArray(list) ? list : [];
    let nextConsumed = normalizeConsumedKeys(consumedKeys, MAX_CONSUMED_KEYS);
    const remaining = [];
    const discarded = [];
    for (const item of safeList) {
      if (isInFlight(item)) {
        nextConsumed = addConsumedKeys(nextConsumed, item);
        discarded.push(item);
        continue;
      }
      remaining.push(item);
    }
    return { remaining, consumedKeys: nextConsumed, discarded };
  }

  function releasePendingClaim(list, target) {
    if (!Array.isArray(list)) return [];
    return list.map((entry) => {
      if (!samePendingIdentity(entry, target)) return entry;
      const { inFlightAt, inFlightToken, ...rest } = entry;
      return rest;
    });
  }

  function consumePendingCallback(list, consumedKeys, target) {
    const safeList = Array.isArray(list) ? list : [];
    const match = safeList.find((entry) => samePendingIdentity(entry, target)) || target;
    const remaining = safeList.filter((entry) => !samePendingIdentity(entry, target));
    return {
      remaining,
      consumedKeys: addConsumedKeys(consumedKeys, match)
    };
  }

  function removeLocalTestPending(list) {
    if (!Array.isArray(list)) return { remaining: [], removed: 0 };
    const remaining = [];
    let removed = 0;
    for (const item of list) {
      if (isLocalTestPending(item)) {
        removed += 1;
        continue;
      }
      remaining.push(item);
    }
    return { remaining, removed };
  }

  return {
    MAX_CONSUMED_KEYS,
    normalizeToolName,
    applyMentionPrefix,
    normalizeGeminiChatUrl,
    isTargetChatMatch,
    normalizeVisibleDraftText,
    hasBlockingDraftText,
    isLocalTestPending,
    pendingConsumeKeys,
    isConsumed,
    addConsumedKeys,
    samePendingIdentity,
    isInFlight,
    claimPendingCallback,
    finalizeStalePendingClaims,
    releasePendingClaim,
    consumePendingCallback,
    removeLocalTestPending
  };
});
