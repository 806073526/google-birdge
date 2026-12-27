const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../auto-approve-core.js');

function makeButton({ text = '', ariaLabel = '', testId = '', disabled = false, closestMatches = [], siblings = null }) {
  const attrs = new Map();
  if (ariaLabel) attrs.set('aria-label', ariaLabel);
  if (testId) attrs.set('data-test-id', testId);
  if (disabled) attrs.set('aria-disabled', 'true');
  const el = {
    textContent: text,
    disabled,
    getAttribute(name) {
      return attrs.get(name) || null;
    },
    closest(selector) {
      for (const item of closestMatches) {
        if (selector.includes(item)) return { matched: item };
      }
      return null;
    },
    parentElement: null
  };
  if (Array.isArray(siblings)) {
    const parent = {
      querySelectorAll() {
        return [el, ...siblings];
      },
      parentElement: null
    };
    el.parentElement = parent;
  }
  return el;
}

// 1. Direct Chinese & English allow buttons in confirmation context
{
  const allowZh = core.classifyApproveDescriptor({
    text: '允许',
    inConfirmContext: true
  });
  assert.equal(allowZh.matched, true);
  assert.equal(allowZh.priority, 2);

  const alwaysAllowZh = core.classifyApproveDescriptor({
    text: '始终允许',
    inConfirmContext: true
  });
  assert.equal(alwaysAllowZh.matched, true);
  assert.equal(alwaysAllowZh.priority, 3);

  const allowEn = core.classifyApproveDescriptor({
    text: 'Allow once',
    inDialog: true
  });
  assert.equal(allowEn.matched, true);
  assert.equal(allowEn.priority, 2);

  const alwaysAllowEn = core.classifyApproveDescriptor({
    text: 'Always allow',
    inDialog: true
  });
  assert.equal(alwaysAllowEn.matched, true);
  assert.equal(alwaysAllowEn.priority, 3);
}

// 2. Negative / destructive / unrelated buttons strictly rejected
{
  for (const label of ['拒绝', '不允许', '取消', '删除', '停止', '发送', 'Deny', 'Reject', 'Cancel', 'Delete', 'Send']) {
    const res = core.classifyApproveDescriptor({
      text: label,
      inDialog: true,
      inConfirmContext: true,
      hasPairedReject: true
    });
    assert.equal(res.matched, false, `should never match negative label: ${label}`);
  }
  const missingContext = core.classifyApproveDescriptor({
    text: '允许',
    inDialog: false,
    inConfirmContext: false,
    hasPairedReject: false
  });
  assert.equal(missingContext.matched, false, 'bare button outside dialog/card/paired-reject context should not match');

  const disabledBtn = core.classifyApproveDescriptor({
    text: '始终允许',
    disabled: true,
    inDialog: true
  });
  assert.equal(disabledBtn.matched, false, 'disabled button should not match');
}

// 3. Candidate selection prefers "始终允许" over "允许一次" and skips excluded/own-UI/cooling-down buttons
{
  const denyBtn = makeButton({ text: '拒绝', closestMatches: ['model-response'] });
  const onceBtn = makeButton({ text: '允许一次', closestMatches: ['model-response'], siblings: [denyBtn] });
  const alwaysBtn = makeButton({ text: '始终允许', closestMatches: ['model-response'], siblings: [denyBtn, onceBtn] });
  const headerAllow = makeButton({ text: '始终允许', closestMatches: ['header', 'model-response'] });

  const best = core.selectBestApproveCandidate([headerAllow, denyBtn, onceBtn, alwaysBtn]);
  assert.equal(best?.element, alwaysBtn, 'should prefer 始终允许 over 允许一次 and ignore header');

  const tracker = core.createApproveCooldownTracker(4000);
  tracker.markClicked(alwaysBtn, 1000);
  assert.equal(tracker.isCoolingDown(alwaysBtn, 2500), true);
  assert.equal(tracker.isCoolingDown(alwaysBtn, 5500), false);

  const fallback = core.selectBestApproveCandidate([denyBtn, onceBtn, alwaysBtn], {
    isCoolingDown: (el) => tracker.isCoolingDown(el, 2500)
  });
  assert.equal(fallback?.element, onceBtn, 'should skip cooling-down button');
}

// 4. Dialog contextual confirm button works when paired with Cancel/取消
{
  const cancelBtn = makeButton({ text: '取消', closestMatches: ['[role="dialog"]'] });
  const confirmBtn = makeButton({ text: '确认', closestMatches: ['[role="dialog"]'], siblings: [cancelBtn] });
  const best = core.selectBestApproveCandidate([cancelBtn, confirmBtn]);
  assert.equal(best?.element, confirmBtn, 'dialog confirm paired with cancel should match');
}

// 5. Static wiring checks across manifest, bridge-store, popup, background, content
{
  const rootDir = path.resolve(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const scripts = manifest.content_scripts[0].js;
  assert.ok(scripts.includes('auto-approve-core.js'), 'manifest must include auto-approve-core.js');
  assert.ok(scripts.indexOf('auto-approve-core.js') < scripts.indexOf('content.js'), 'auto-approve-core.js must load before content.js');

  const storeSrc = fs.readFileSync(path.join(rootDir, 'bridge-store.js'), 'utf8');
  assert.match(storeSrc, /autoApproveEnabled:\s*true/, 'bridge-store must default autoApproveEnabled to true');

  const popupHtml = fs.readFileSync(path.join(rootDir, 'popup.html'), 'utf8');
  assert.match(popupHtml, /id="autoApproveEnabled"/, 'popup.html must expose autoApproveEnabled checkbox');

  const popupJs = fs.readFileSync(path.join(rootDir, 'popup.js'), 'utf8');
  assert.match(popupJs, /autoApproveEnabled/, 'popup.js must wire autoApproveEnabled');

  const bgSrc = fs.readFileSync(path.join(rootDir, 'background.js'), 'utf8');
  assert.match(bgSrc, /auto-approve-core\.js/, 'background.js executeScript must inject auto-approve-core.js on reload');
  assert.match(bgSrc, /floating-panel-core\.js/, 'background.js executeScript must inject floating-panel-core.js on reload');

  const contentSrc = fs.readFileSync(path.join(rootDir, 'content.js'), 'utf8');
  assert.match(contentSrc, /scanAndClickAutoApprove/, 'content.js must include scanAndClickAutoApprove');
  assert.match(contentSrc, /changes\.autoApproveEnabled/, 'content.js must react to storage changes for autoApproveEnabled');
}

console.log('auto-approve tests passed: zh/en allow & always-allow, priority, negative/context/header guards, cooldown, dialog confirm, and extension wiring');
