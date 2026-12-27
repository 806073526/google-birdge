(function initAutoApproveCore(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.T3AutoApproveCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createAutoApproveCore() {
  const DEFAULT_COOLDOWN_MS = 4000;

  const NEGATIVE_LABEL_PATTERN = /^(?:拒绝|不允许|取消|不同意|取消操作|停止|关闭|删除|跳过|返回|暂不|以后再说|deny|reject|cancel|decline|disallow|dismiss|close|stop|delete|remove|skip|back|not\s+now|no\s+thanks|send|发送)$/i;
  const NEGATIVE_TESTID_PATTERN = /(?:deny|reject|cancel|decline|disallow|dismiss|close|delete|remove|stop)/i;

  const ALWAYS_ALLOW_LABEL_PATTERN = /^(?:始终允许|总是允许|一律允许|始终同意|始终批准|总是同意|一直允许|allow\s+always|always\s+allow|allow\s+all|always\s+approve|always\s+accept)$/i;
  const ALWAYS_ALLOW_TESTID_PATTERN = /(?:always[-_]?allow|allow[-_]?always|always[-_]?approve|allow[-_]?all)/i;

  const DIRECT_ALLOW_LABEL_PATTERN = /^(?:允许|允许一次|仅此一次|仅允许一次|批准|同意|授权|确认执行|确认操作|允许运行|继续并允许|允许并继续|allow|allow\s+once|allow\s+this\s+time|approve|approve\s+once|accept)$/i;
  const CONTEXTUAL_CONFIRM_LABEL_PATTERN = /^(?:确认|确定|继续|运行|执行|confirm|run|execute|ok|yes)$/i;
  const ALLOW_TESTID_PATTERN = /(?:^|[-_])(?:allow|approve|confirm[-_]?tool|confirm[-_]?action|tool[-_]?approve|mcp[-_]?approve)(?:$|[-_])/i;

  const DIALOG_OR_CONFIRM_CONTAINER_SELECTOR = [
    '[role="dialog"]',
    '[role="alertdialog"]',
    'mat-dialog-container',
    'mat-card',
    '.cdk-overlay-pane',
    'model-response',
    'response-container',
    'section[data-test-id="model-response"]',
    '[class*="confirm" i]',
    '[class*="approval" i]',
    '[class*="permission" i]',
    '[data-test-id*="confirm" i]',
    '[data-testid*="confirm" i]',
    '[data-test-id*="approval" i]',
    '[data-testid*="approval" i]',
    '[data-test-id*="permission" i]',
    '[data-testid*="permission" i]',
    '[data-test-id*="tool" i]',
    '[data-testid*="tool" i]'
  ].join(', ');

  const EXCLUDED_ANCESTOR_SELECTOR = 'header, nav, aside, rich-textarea, [contenteditable="true"]';

  function normalizeText(value) {
    return String(value ?? '')
      .replace(/[\uFEFF\u200B-\u200F\u2060-\u206F]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isNegativeDescriptor(descriptor = {}) {
    const text = normalizeText(descriptor.text);
    const aria = normalizeText(descriptor.ariaLabel);
    const testId = normalizeText(descriptor.testId);
    if (text && NEGATIVE_LABEL_PATTERN.test(text)) return true;
    if (aria && NEGATIVE_LABEL_PATTERN.test(aria)) return true;
    if (testId && NEGATIVE_TESTID_PATTERN.test(testId)) return true;
    return false;
  }

  function classifyApproveDescriptor(descriptor = {}) {
    if (!descriptor || descriptor.disabled === true) {
      return { matched: false, priority: 0, reason: 'disabled' };
    }
    const text = normalizeText(descriptor.text);
    const aria = normalizeText(descriptor.ariaLabel);
    const testId = normalizeText(descriptor.testId);
    const inDialog = descriptor.inDialog === true;
    const inConfirmContext = descriptor.inConfirmContext === true;
    const hasPairedReject = descriptor.hasPairedReject === true;

    if (!text && !aria && !testId) {
      return { matched: false, priority: 0, reason: 'empty' };
    }
    if (isNegativeDescriptor({ text, ariaLabel: aria, testId })) {
      return { matched: false, priority: 0, reason: 'negative' };
    }

    const label = text || aria;
    const candidates = [text, aria].filter(Boolean);

    // Priority 3: "Always allow" / "始终允许"
    if (
      candidates.some((item) => ALWAYS_ALLOW_LABEL_PATTERN.test(item))
      || (testId && ALWAYS_ALLOW_TESTID_PATTERN.test(testId))
    ) {
      if (inDialog || inConfirmContext || hasPairedReject) {
        return { matched: true, priority: 3, kind: 'always_allow', label: label || testId };
      }
      return { matched: false, priority: 0, reason: 'missing-context' };
    }

    // Priority 2: Direct "Allow" / "允许" / "批准" / "同意"
    if (
      candidates.some((item) => DIRECT_ALLOW_LABEL_PATTERN.test(item))
      || (testId && ALLOW_TESTID_PATTERN.test(testId))
    ) {
      if (inDialog || inConfirmContext || hasPairedReject) {
        return { matched: true, priority: 2, kind: 'allow', label: label || testId };
      }
      return { matched: false, priority: 0, reason: 'missing-context' };
    }

    // Priority 1: Contextual "Confirm" / "确认" / "运行" inside a dialog or inline confirmation card with a paired reject/cancel button
    if (
      (inDialog || inConfirmContext)
      && hasPairedReject
      && candidates.some((item) => CONTEXTUAL_CONFIRM_LABEL_PATTERN.test(item))
    ) {
      return { matched: true, priority: 1, kind: 'dialog_confirm', label: label || testId };
    }

    return { matched: false, priority: 0, reason: 'no-match' };
  }

  function hasPairedRejectButton(el, isVisibleFn) {
    if (!el) return false;
    let container = el.parentElement || null;
    for (let depth = 0; depth < 5 && container; depth += 1) {
      if (typeof container.querySelectorAll === 'function') {
        const siblings = Array.from(container.querySelectorAll('button, [role="button"]'));
        if (siblings.length >= 2 && siblings.length <= 10) {
          for (const sib of siblings) {
            if (sib === el) continue;
            if (typeof isVisibleFn === 'function' && !isVisibleFn(sib)) continue;
            const desc = {
              text: sib.textContent || '',
              ariaLabel: typeof sib.getAttribute === 'function' ? (sib.getAttribute('aria-label') || '') : '',
              testId: typeof sib.getAttribute === 'function'
                ? (sib.getAttribute('data-test-id') || sib.getAttribute('data-testid') || '')
                : ''
            };
            if (isNegativeDescriptor(desc)) return true;
          }
        }
      }
      container = container.parentElement || null;
    }
    return false;
  }

  function hasPotentialApproveLabel(descriptor = {}) {
    const text = normalizeText(descriptor.text);
    const aria = normalizeText(descriptor.ariaLabel);
    const testId = normalizeText(descriptor.testId);
    if (!text && !aria && !testId) return false;
    if (isNegativeDescriptor({ text, ariaLabel: aria, testId })) return false;
    const candidates = [text, aria].filter(Boolean);
    if (candidates.some((item) => (
      ALWAYS_ALLOW_LABEL_PATTERN.test(item)
      || DIRECT_ALLOW_LABEL_PATTERN.test(item)
      || CONTEXTUAL_CONFIRM_LABEL_PATTERN.test(item)
    ))) {
      return true;
    }
    if (testId && (ALWAYS_ALLOW_TESTID_PATTERN.test(testId) || ALLOW_TESTID_PATTERN.test(testId))) {
      return true;
    }
    return false;
  }

  function selectBestApproveCandidate(buttons, options = {}) {
    const isVisibleFn = typeof options.isVisible === 'function' ? options.isVisible : () => true;
    const isOwnUiFn = typeof options.isOwnUi === 'function' ? options.isOwnUi : () => false;
    const isCoolingDownFn = typeof options.isCoolingDown === 'function' ? options.isCoolingDown : () => false;

    let best = null;
    for (const el of buttons || []) {
      if (!el) continue;
      const disabled = Boolean(
        el.disabled
        || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')
      );
      if (disabled) continue;

      const text = el.textContent || '';
      const ariaLabel = typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '';
      const testId = typeof el.getAttribute === 'function'
        ? (el.getAttribute('data-test-id') || el.getAttribute('data-testid') || '')
        : '';

      // Fast pre-filter before expensive DOM/layout operations (isVisible, closest, sibling queries)
      if (!hasPotentialApproveLabel({ text, ariaLabel, testId })) continue;
      if (isOwnUiFn(el)) continue;
      if (typeof el.closest === 'function' && el.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue;
      if (!isVisibleFn(el)) continue;
      if (isCoolingDownFn(el)) continue;

      const inDialog = Boolean(
        typeof el.closest === 'function'
        && el.closest('[role="dialog"], [role="alertdialog"], mat-dialog-container, .cdk-overlay-pane')
      );
      const inConfirmContext = Boolean(
        inDialog
        || (typeof el.closest === 'function' && el.closest(DIALOG_OR_CONFIRM_CONTAINER_SELECTOR))
      );
      const hasPairedReject = hasPairedRejectButton(el, isVisibleFn);

      const result = classifyApproveDescriptor({
        text,
        ariaLabel,
        testId,
        disabled,
        inDialog,
        inConfirmContext,
        hasPairedReject
      });

      if (!result.matched) continue;
      if (!best || result.priority > best.priority) {
        best = { element: el, ...result };
      }
    }
    return best;
  }

  function createApproveCooldownTracker(cooldownMs = DEFAULT_COOLDOWN_MS) {
    const windowMs = Math.max(500, Number(cooldownMs) || DEFAULT_COOLDOWN_MS);
    const clickedAt = new WeakMap();
    return {
      isCoolingDown(el, nowMs = Date.now()) {
        if (!el || (typeof el !== 'object' && typeof el !== 'function')) return false;
        const last = clickedAt.get(el);
        return typeof last === 'number' && (nowMs - last) < windowMs;
      },
      markClicked(el, nowMs = Date.now()) {
        if (!el || (typeof el !== 'object' && typeof el !== 'function')) return;
        clickedAt.set(el, nowMs);
      }
    };
  }

  return {
    DEFAULT_COOLDOWN_MS,
    normalizeText,
    isNegativeDescriptor,
    classifyApproveDescriptor,
    hasPairedRejectButton,
    selectBestApproveCandidate,
    createApproveCooldownTracker
  };
});
