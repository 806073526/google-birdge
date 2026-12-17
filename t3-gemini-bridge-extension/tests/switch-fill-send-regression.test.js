const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const extensionDir = path.resolve(__dirname, '..');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const pending = require('../pending-consumption-core.js');
const mention = require('../mention-prefix.js');
const pendingApi = globalThis.T3PendingConsumption;

function extractFunction(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `缺少函数 ${name}`);
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let paramEnd = parenStart;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        paramEnd = i;
        break;
      }
    }
  }
  const braceStart = source.indexOf('{', paramEnd);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`无法提取函数 ${name}`);
}

function loadFns(names, globals) {
  const code = names.map((name) => extractFunction(contentSource, name)).join('\n;\n');
  const context = { ...globals };
  vm.createContext(context);
  vm.runInContext(code, context);
  return context;
}

const CHAT_A = 'https://gemini.google.com/app/chat-a';
const CHAT_B = 'https://gemini.google.com/app/chat-b';

async function run() {
  // 1) 全自动队列投递必须按当前 settings 实时构造 payload，不能被入队时的旧快照降级。
  assert.match(
    backgroundSource,
    /function buildLivePayload\(event, settings, counts, targetChatUrl = ''\)/,
    '应保留统一实时 payload 构造器'
  );
  assert.match(
    backgroundSource,
    /const payload = buildLivePayload\(event, settings, counts, event\.targetChatUrl \|\| ''\);/,
    'sendEventToTab 应每次按当前 settings 重新构造 mode 与 autoSendAllowed'
  );
  assert.match(
    backgroundSource,
    /mode: settings\.mode === 'full' \? 'full' : 'semi'/,
    '队列投递必须透传实时全自动模式'
  );
  assert.doesNotMatch(
    backgroundSource,
    /claimedItem\.payload\s*=\s*\{[\s\S]{0,300}\.\.\.livePayload/,
    '不应把降级逻辑写在队列项不可达的 payload 快照上'
  );
  const deliverPendingStart = backgroundSource.indexOf('async function deliverPendingItemInner(');
  const deliverPendingBody = backgroundSource.slice(deliverPendingStart, deliverPendingStart + 6000);
  assert.match(
    deliverPendingBody,
    /deliverEventToBoundTab\([^)]*settings[^)]*\{[^}]*fromBackgroundQueue: true/,
    '队列补发必须带 fromBackgroundQueue 标记并复用当前 settings'
  );
  assert.match(
    backgroundSource,
    /const callbackText = withLiveMention\(settings, buildCallbackText\(event\)\)/,
    '全自动队列补发必须带 @ 工具前缀'
  );
  assert.equal(
    pendingApi.applyMentionPrefix('Local Windows Dev Mcp', '[T3回调][COMPLETED] 完成'),
    '@Local Windows Dev Mcp [T3回调][COMPLETED] 完成'
  );

  // 2) 等待发送按钮：最多 2.5s、每 150ms 轮询、期间持续校验目标会话。
  assert.match(contentSource, /const SEND_WAIT_MS = 2500;/);
  let clock = 0;
  const disabledBtn = { isConnected: true, disabled: true, getAttribute: () => '', hasAttribute: () => false };
  const enabledBtn = { isConnected: true, disabled: false, getAttribute: () => '', hasAttribute: () => false };
  let findCalls = 0;
  let inputEvents = 0;
  const fns = loadFns(
    ['waitForSendButton', 'waitForFilledTextSettled', 'clearEditableInput', 'cleanupOwnedFill', 'fillInput', 'hasBlockingDraftInput', 'isOwnedExtensionDraft', 'getInputText', 'sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected'],
    {
      SEND_WAIT_MS: 2500,
      FILLED_TEXT_WAIT_MS: 1500,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      isCurrentChatTarget: () => true,
      findInput: () => ({ isConnected: true }),
      findSendButton: () => {
        findCalls += 1;
        return findCalls >= 3 ? enabledBtn : disabledBtn;
      },
      isButtonEnabled: (btn) => Boolean(btn && !btn.disabled),
      isGenerating: () => false,
      dispatchInputEvents: () => { inputEvents += 1; },
      setNativeValue: () => {},
      selectEditableContents: () => {},
      recordFillDiag: (d) => d,
      pendingConsumption: pending,
      document: { execCommand: () => true },
      KeyboardEvent: function KeyboardEvent() {}
    }
  );

  const waited = await fns.waitForSendButton(2500, CHAT_A);
  assert.equal(waited.targetMismatch, false);
  assert.equal(waited.button, enabledBtn, '按钮解除 disabled 后应立刻返回并点击');
  assert.equal(clock, 300, '每 150ms 轮询一次，第 3 次就绪');
  assert.ok(inputEvents >= 2, '等待按钮期间应继续派发输入事件促使 Angular 刷新按钮状态');

  // 目标会话切走时立刻返回 targetMismatch，绝不能继续等待或发送。
  const mismatchFns = loadFns(['waitForSendButton'], {
    SEND_WAIT_MS: 2500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => false,
    findInput: () => null,
    findSendButton: () => enabledBtn,
    isButtonEnabled: () => true,
    isGenerating: () => false,
    dispatchInputEvents: () => {},
    getInputText: () => ''
  });

  // 3.1) Gemini 工具芯片：innerText 不含字面 '@'，并可能夹带零宽字符/BOM，仍应识别为本次填入成功。
  const chipHead = 'Local Windows Dev Mcp [T3回调][COMPLETED] 线程完成';
  const chipTail = '已完成，请查看最新结果。';
  const expectedChip = `@Local Windows Dev Mcp [T3回调][COMPLETED] 线程完成${chipTail}`;
  assert.equal(
    fns.inputTextMatchesExpected(`\uFEFF${chipHead}\u200B${chipTail}`, expectedChip),
    true,
    '工具芯片渲染后 @ 消失或混入零宽字符，不应误判为草稿变化'
  );
  assert.equal(
    fns.inputTextMatchesExpected(`@${chipHead} ${chipTail}`, expectedChip),
    true,
    '纯文本 @ 前缀输入也应匹配'
  );
  assert.equal(
    fns.inputTextMatchesExpected(`用户正在输入：${chipHead}`, expectedChip),
    false,
    '前面拼入用户草稿必须判定不匹配'
  );
  assert.equal(
    fns.inputTextMatchesExpected('你这就搞串了啊', expectedChip),
    false,
    '完全无关的用户输入必须判定不匹配'
  );
  assert.equal(
    fns.inputTextMatchesExpected(chipHead, expectedChip),
    false,
    '明显截断、缺少正文的文本不应被当作已稳定填入'
  );
  assert.equal(
    fns.inputTextMatchesExpected(`${expectedChip} ${expectedChip}`, expectedChip),
    false,
    '重复拼接的长正文必须判定不匹配'
  );
  assert.equal(
    fns.inputTextMatchesExpected('继续 继续', '继续'),
    false,
    '重复拼接的短正文必须判定不匹配'
  );
  assert.equal(
    fns.inputTextMatchesExpected('@Local Windows Dev Mcp 继续 @Local Windows Dev Mcp 继续', '@Local Windows Dev Mcp 继续'),
    false,
    '重复拼接的带 @ 前缀短指令必须判定不匹配'
  );
  const mismatch = await mismatchFns.waitForSendButton(2500, CHAT_A);
  assert.equal(mismatch.button, null);
  assert.equal(mismatch.targetMismatch, true);

  // 按钮一直 disabled 时应在 2.5s 超时返回，而不是瞬间失败。
  clock = 0;
  const timeoutFns = loadFns(['waitForSendButton'], {
    SEND_WAIT_MS: 2500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => true,
    findInput: () => null,
    findSendButton: () => disabledBtn,
    isButtonEnabled: () => false,
    isGenerating: () => false,
    dispatchInputEvents: () => {},
    getInputText: () => ''
  });
  const timedOut = await timeoutFns.waitForSendButton(2500, CHAT_A);
  assert.equal(timedOut.button, disabledBtn);
  assert.equal(clock, 2550, '每 150ms 轮询直到 2.5s 超时');

  // 3) 写入后不用一次性校验误判草稿：SPA 短暂空值后恢复预期文本要等待稳定并放行。
  const expected = '@Local Windows Dev Mcp [T3回调][COMPLETED] 线程完成';
  const snapshots = ['', '', expected, expected, expected];
  let textIdx = 0;
  let dispatchCount = 0;
  clock = 0;
  const fillFns = loadFns(['sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected', 'waitForFilledTextSettled'], {
    FILLED_TEXT_WAIT_MS: 1500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => true,
    findInput: () => ({ isConnected: true }),
    getInputText: () => snapshots[Math.min(textIdx++, snapshots.length - 1)],
    dispatchInputEvents: () => { dispatchCount += 1; }
  });
  const settled = await fillFns.waitForFilledTextSettled(CHAT_A, expected, 1500);
  assert.equal(settled.ok, true, 'SPA 切换后的短暂空/未同步文本不得直接误判为草稿');
  assert.equal(settled.action, 'settled');
  assert.ok(dispatchCount >= 1, '读不到文本时应重新派发 input 事件等待 Angular 同步');
  assert.ok(clock < 1500, '文本恢复后应在稳定窗口后及时放行，不必等满超时');

  // 确实出现用户其他文本时仍必须拒绝。
  const draftFns = loadFns(['sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected', 'waitForFilledTextSettled'], {
    FILLED_TEXT_WAIT_MS: 1500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => true,
    findInput: () => ({ isConnected: true }),
    getInputText: () => '用户正在输入的草稿',
    dispatchInputEvents: () => {}
  });
  const draft = await draftFns.waitForFilledTextSettled(CHAT_A, expected, 1500);
  assert.equal(draft.ok, false);
  assert.equal(draft.action, 'rejected-draft');

  // 目标会话变化必须拒绝。
  const targetFns = loadFns(['sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected', 'waitForFilledTextSettled'], {
    FILLED_TEXT_WAIT_MS: 1500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => false,
    findInput: () => null,
    getInputText: () => '',
    dispatchInputEvents: () => {}
  });
  const targetLost = await targetFns.waitForFilledTextSettled(CHAT_A, expected, 1500);
  assert.equal(targetLost.action, 'rejected-target');

  // 超时仍是空文本时返回可重试 queued，并清理本次填入，避免留下伪草稿阻塞下一轮。
  clock = 0;
  const emptyFns = loadFns(['sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected', 'waitForFilledTextSettled'], {
    FILLED_TEXT_WAIT_MS: 1500,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    isCurrentChatTarget: () => true,
    findInput: () => null,
    getInputText: () => '',
    dispatchInputEvents: () => {}
  });
  const empty = await emptyFns.waitForFilledTextSettled(CHAT_A, expected, 1500);
  assert.equal(empty.ok, false);
  assert.equal(empty.retryable, true);
  assert.match(contentSource, /if \(settled\.retryable === true[\s\S]{0,220}await cleanupOwnedFill\(cur, outgoingText, targetChatUrl\)/);

  // 3.2) fillInput 原子性与安全护栏：
  //      a) 存在任何非空用户草稿时，坚决拦截且不清空/不覆盖；
  //      b) 写入前强制清空并校验 trim() === ''，若未能彻底清空则立即中止写入并报错；
  //      c) 写入后校验正文一致，失败/半截内容主动清理，连续重试绝不拼接。
  function createMockEditable(initialText = '', options = {}) {
    const el = {
      tagName: 'DIV',
      isConnected: true,
      innerText: initialText,
      textContent: initialText,
      focused: false,
      focus() { this.focused = true; },
      dispatchEvent() { return true; },
      replaceChildren() {
        if (options.stubbornText) return;
        this.innerText = '';
        this.textContent = '';
      }
    };
    return el;
  }
  function createFillHarness(el, execBehavior = {}) {
    const events = [];
    const execCalls = [];
    let clock = 0;
    const harness = loadFns(
      ['sanitizeVisibleInputText', 'normalizeInputComparable', 'inputTextMatchesExpected', 'getInputText', 'hasBlockingDraftInput', 'clearEditableInput', 'cleanupOwnedFill', 'isOwnedExtensionDraft', 'fillInput'],
      {
        pendingConsumption: pending,
        findInput: () => el,
        isCurrentChatTarget: () => true,
        setNativeValue: () => {},
        selectEditableContents: () => { el.focused = true; },
        dispatchInputEvents: (_target, data, inputType) => { events.push({ data, inputType }); },
        recordFillDiag: (diag) => diag,
        sleep: async (ms) => { clock += ms; },
        KeyboardEvent: function KeyboardEvent(type) { this.type = type; },
        window: { getSelection: () => null },
        document: {
          execCommand: (cmd, _ui, value) => {
            execCalls.push({ cmd, value });
            if (cmd === 'delete') {
              if (typeof execBehavior.onDelete === 'function') return execBehavior.onDelete(el);
              el.innerText = '';
              el.textContent = '';
              return true;
            }
            if (cmd === 'insertText') {
              if (typeof execBehavior.onInsert === 'function') return execBehavior.onInsert(el, value);
              el.innerText = `${el.innerText}${value}`;
              el.textContent = `${el.textContent}${value}`;
              return true;
            }
            return true;
          }
        }
      }
    );
    return { harness, events, execCalls };
  }

  // a) 用户草稿保护：不得清空也不得覆盖
  const userDraftEl = createMockEditable('用户自己正在写的草稿');
  const userHarness = createFillHarness(userDraftEl);
  const draftBlocked = await userHarness.harness.fillInput('@Local Windows Dev Mcp [T3回调][COMPLETED] 测试');
  assert.equal(draftBlocked.ok, false);
  assert.equal(draftBlocked.action, 'rejected-draft');
  assert.equal(userDraftEl.innerText, '用户自己正在写的草稿', '存在非空草稿时绝不能清空或修改输入框');
  assert.equal(userHarness.execCalls.length, 0, '检测到非空草稿时不得触发 delete 或 insertText');

  // b) 写入前未能清空干净（例如残留不可删 DOM）：立即中止写入，绝不带着旧文本 insertText 造成拼接
  const stubbornEl = createMockEditable('\u200B', { stubbornText: true });
  const stubbornHarness = createFillHarness(stubbornEl, {
    onDelete: (el) => {
      // 模拟删除后仍有残留可见文本出现，且 replaceChildren 也未清掉
      el.innerText = '残留脏节点';
      el.textContent = '残留脏节点';
      return false;
    }
  });
  const preClearFailed = await stubbornHarness.harness.fillInput('@Local Windows Dev Mcp [T3回调][COMPLETED] 测试');
  assert.equal(preClearFailed.ok, false);
  assert.equal(preClearFailed.action, 'fill-failed');
  assert.equal(preClearFailed.stage, 'pre-clear');
  assert.equal(
    stubbornHarness.execCalls.some((c) => c.cmd === 'insertText'),
    false,
    '清空前校验未归零时必须立即中止，绝不允许继续 insertText'
  );

  // c) 写入后校验不一致（半截/拼接内容）：主动清理避免留下脏草稿
  const corruptEl = createMockEditable('');
  const corruptHarness = createFillHarness(corruptEl, {
    onInsert: (el, value) => {
      el.innerText = value.slice(0, 12);
      el.textContent = value.slice(0, 12);
      return true;
    }
  });
  const payload = '@Local Windows Dev Mcp [T3回调][COMPLETED] 线程「验收」已完成，请查看最新结果。';
  const postVerifyFailed = await corruptHarness.harness.fillInput(payload);
  assert.equal(postVerifyFailed.ok, false);
  assert.equal(postVerifyFailed.action, 'fill-failed');
  assert.equal(postVerifyFailed.stage, 'post-verify');
  assert.equal(postVerifyFailed.cleanedUp, true);
  assert.equal(corruptEl.innerText, '', '写入后校验失败时必须主动清理刚写入的半截内容');

  // c2) 异步协调器（如 Lexical 延迟一个 microtask/tick 才提交 DOM）不得叠加 textContent 兜底造成双倍拼接
  const asyncLexicalEl = createMockEditable('');
  const asyncLexicalHarness = createFillHarness(asyncLexicalEl, {
    onInsert: (el, value) => {
      setTimeout(() => {
        el.innerText = value;
        el.textContent = value;
      }, 10);
      return true;
    }
  });
  asyncLexicalHarness.harness.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const asyncLexicalRes = await asyncLexicalHarness.harness.fillInput(payload);
  assert.equal(asyncLexicalRes.ok, true);
  assert.equal(asyncLexicalRes.usedFallback, false, '异步协调器生效时不得叠加 textContent 兜底');
  assert.equal(asyncLexicalEl.innerText, payload);

  // d) 正常写入与连续重试（模拟发送后清空再写下一条）：绝不发生拼接
  const cleanEl = createMockEditable('\u200B');
  const cleanHarness = createFillHarness(cleanEl);
  const fill1 = await cleanHarness.harness.fillInput(payload);
  assert.equal(fill1.ok, true);
  assert.equal(cleanEl.innerText, payload);
  cleanEl.innerText = '';
  cleanEl.textContent = '';
  const payload2 = '@Local Windows Dev Mcp [T3回调][COMPLETED] 线程「第二轮」已完成，请查看最新结果。';
  const fill2 = await cleanHarness.harness.fillInput(payload2);
  assert.equal(fill2.ok, true);
  assert.equal(cleanEl.innerText, payload2, '连续回调写入只能保留当前正文，绝不能拼接前一次文本');

  // e) cleanupOwnedFill 仅清理扩展自身写入的片段，绝不误清用户无关输入
  const ownPartialEl = createMockEditable(payload.slice(0, 20));
  const ownCleanup = await createFillHarness(ownPartialEl).harness.cleanupOwnedFill(ownPartialEl, payload, CHAT_A);
  assert.equal(ownCleanup.cleaned, true);
  assert.equal(ownPartialEl.innerText, '');
  const foreignEl = createMockEditable('这是用户突然输入的内容');
  const foreignCleanup = await createFillHarness(foreignEl).harness.cleanupOwnedFill(foreignEl, payload, CHAT_A);
  assert.equal(foreignCleanup.cleaned, false);
  assert.equal(foreignEl.innerText, '这是用户突然输入的内容');

  assert.match(
    contentSource,
    /if \(hasBlockingDraftInput\(currentInput\)\)[\s\S]{0,400}rejected-draft/,
    '存在非空草稿时必须触发硬护栏拒绝'
  );
  assert.match(
    contentSource,
    /if \(!stillHasText \|\| isGenerating\(\)\) \{\s*sendConfirmed = true;/,
    '发送确认成功后才标记 sendConfirmed'
  );

  // 4) 发送只允许一轮主点击 + 最多一次确认后的兜底，禁止重复点击循环。
  const processStart = contentSource.indexOf('async function processItem(');
  const processBody = contentSource.slice(processStart, contentSource.indexOf('\n  function persistQueue', processStart));
  assert.match(processBody, /const sendButtonWait = await waitForSendButton\(SEND_WAIT_MS, targetChatUrl\);/);
  assert.match(processBody, /const settled = await waitForFilledTextSettled\(targetChatUrl, outgoingText, FILLED_TEXT_WAIT_MS\);/);
  assert.match(processBody, /if \(shouldClaimSend\)[\s\S]{0,260}duplicate-send/);
  assert.doesNotMatch(processBody, /while\s*\([^)]*\)\s*\{[^}]*tryClickSend/);

  // 5) processItem 端到端闭环：首次发送 -> 连续第二条无拼接 -> 发送失败主动清理再重试 -> 用户草稿强拦截
  const e2eEl = createMockEditable('\u200B');
  let e2eGenerating = false;
  let e2eSendEnabled = true;
  let e2eShouldSendTakeEffect = true;
  const e2eStorage = {};
  const e2eDiagHistory = [];
  let e2eClock = 10000;
  const e2eContext = loadFns(
    [
      'sanitizeVisibleInputText',
      'normalizeInputComparable',
      'inputTextMatchesExpected',
      'getInputText',
      'hasBlockingDraftInput',
      'isOwnedExtensionDraft',
      'clearEditableInput',
      'cleanupOwnedFill',
      'fillInput',
      'waitForFilledTextSettled',
      'waitForSendButton',
      'tryClickSend',
      'tryPressEnter',
      'waitForSendStarted',
      'isButtonEnabled',
      'isExpectedConversationMatched',
      'processItem'
    ],
    {
      SEND_WAIT_MS: 300,
      SETTLE_AFTER_FILL_MS: 10,
      FILLED_TEXT_WAIT_MS: 300,
      INFLIGHT_SEND_LOCK_TTL_MS: 15000,
      pendingConsumption: pending,
      processing: false,
      autoContinueProgrammaticSend: false,
      assistantBaselineReady: false,
      lastFillDiag: null,
      inFlightSendKeys: new Set(),
      setTimeout,
      clearTimeout,
      now: () => e2eClock,
      sleep: async (ms) => { e2eClock += ms; },
      isCurrentChatTarget: () => true,
      findInput: () => e2eEl,
      isGenerating: () => e2eGenerating,
      busyReason: () => '',
      getSettingsForMention: async () => ({ autoMentionEnabled: true, autoMentionToolName: 'Local Windows Dev Mcp' }),
      withMentionPrefix: (toolName, bodyText) => pending.applyMentionPrefix(toolName, bodyText),
      setNativeValue: () => {},
      selectEditableContents: () => { e2eEl.focused = true; },
      dispatchInputEvents: () => {},
      findSendButton: () => ({
        isConnected: true,
        disabled: !e2eSendEnabled,
        getAttribute: () => '',
        hasAttribute: () => false,
        click: () => {
          if (e2eShouldSendTakeEffect) {
            e2eEl.innerText = '';
            e2eEl.textContent = '';
            e2eGenerating = true;
          }
        }
      }),
      isVisible: () => true,
      showToast: () => {},
      persistQueue: async () => {},
      onDomActivity: () => {},
      scheduleStableAssistantCheck: () => {},
      recordFillDiag: (diag) => {
        e2eDiagHistory.push(diag);
        return diag;
      },
      KeyboardEvent: function KeyboardEvent(type) { this.type = type; },
      window: { getSelection: () => null },
      chrome: {
        storage: {
          local: {
            get: async (key) => (typeof key === 'string' ? { [key]: e2eStorage[key] } : {}),
            set: async (obj) => { Object.assign(e2eStorage, obj); },
            remove: async (key) => { delete e2eStorage[key]; }
          }
        }
      },
      document: {
        execCommand: (cmd, _ui, value) => {
          if (cmd === 'delete') {
            e2eEl.innerText = '';
            e2eEl.textContent = '';
            return true;
          }
          if (cmd === 'insertText') {
            e2eEl.innerText = `${e2eEl.innerText}${value}`;
            e2eEl.textContent = `${e2eEl.textContent}${value}`;
            return true;
          }
          return true;
        }
      }
    }
  );

  const res1 = await e2eContext.processItem({
    id: 'p-1',
    callbackId: 'cb-1',
    callbackText: '[T3回调][COMPLETED] 线程「第1轮」已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更。',
    targetChatUrl: CHAT_A,
    fromBackgroundQueue: true,
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-1', threadId: 'mcp:t', runId: 'run-1' }
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.action, 'sent');
  assert.equal(e2eEl.innerText, '');

  // 连续第二条回调，无残留、无拼接
  e2eGenerating = false;
  const res2 = await e2eContext.processItem({
    id: 'p-2',
    callbackId: 'cb-2',
    callbackText: '[T3回调][COMPLETED] 线程「第2轮」已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更。',
    targetChatUrl: CHAT_A,
    fromBackgroundQueue: true,
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-2', threadId: 'mcp:t', runId: 'run-2' }
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.action, 'sent');
  assert.equal(e2eEl.innerText, '');

  // 发送失败（按钮未生效）时主动清理本次写入，随后重试不发生文本拼接
  e2eGenerating = false;
  e2eSendEnabled = false;
  e2eShouldSendTakeEffect = false;
  const resFail = await e2eContext.processItem({
    id: 'p-3',
    callbackId: 'cb-3',
    callbackText: '[T3回调][COMPLETED] 线程「第3轮」已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更。',
    targetChatUrl: CHAT_A,
    fromBackgroundQueue: true,
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-3', threadId: 'mcp:t', runId: 'run-3' }
  });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.action, 'queued');
  assert.equal(resFail.retryable, true);
  assert.equal(e2eEl.innerText, '', '自动发送未生效时必须主动清理本次填入内容，不能留下脏草稿');
  assert.equal(e2eDiagHistory[e2eDiagHistory.length - 1].cleanedUp, true);

  // 清理后重试发送成功（需要新建 eventId 以避开 15s sendOnceKey TTL 锁，或验证同正文重试无拼接）
  e2eSendEnabled = true;
  e2eShouldSendTakeEffect = true;
  const resRetry = await e2eContext.processItem({
    id: 'p-3b',
    callbackId: 'cb-3b',
    callbackText: '[T3回调][COMPLETED] 线程「第3轮」已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更。',
    targetChatUrl: CHAT_A,
    fromBackgroundQueue: true,
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-3b', threadId: 'mcp:t', runId: 'run-3b' }
  });
  assert.equal(resRetry.ok, true);
  assert.equal(resRetry.action, 'sent');

  // 用户自己输入草稿时坚决拒绝，不清空不覆盖
  e2eGenerating = false;
  e2eEl.innerText = '用户正在编辑的重要回复';
  e2eEl.textContent = '用户正在编辑的重要回复';
  const resDraft = await e2eContext.processItem({
    id: 'p-4',
    callbackId: 'cb-4',
    callbackText: '[T3回调][COMPLETED] 线程「第4轮」已完成。',
    targetChatUrl: CHAT_A,
    fromBackgroundQueue: true,
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-4', threadId: 'mcp:t', runId: 'run-4' }
  });
  assert.equal(resDraft.ok, false);
  assert.equal(resDraft.action, 'rejected-draft');
  assert.equal(e2eEl.innerText, '用户正在编辑的重要回复');

  // 5.1) 填框前最后一道 expectedConversationId / window.location.pathname 校验（url_mismatch）
  let mismatchFillCalled = false;
  let mismatchHref = 'https://gemini.google.com/app/chat-b';
  let mismatchPath = '/app/chat-b';
  const mismatchGuardContext = loadFns(
    [
      'normalizeTargetChatUrl',
      'isCurrentChatTarget',
      'isExpectedConversationMatched',
      'processItem'
    ],
    {
      pendingConsumption: pending,
      routeQueue: require('../route-queue-core.js'),
      findInput: () => {
        mismatchFillCalled = true;
        return { isConnected: true };
      },
      location: {
        get href() { return mismatchHref; },
        get pathname() { return mismatchPath; }
      },
      window: {
        location: {
          get href() { return mismatchHref; },
          get pathname() { return mismatchPath; }
        }
      }
    }
  );
  const urlMismatchResult = await mismatchGuardContext.processItem({
    id: 'p-mismatch',
    callbackId: 'cb-mismatch',
    callbackText: '[T3回调][COMPLETED] 不应错写',
    targetChatUrl: CHAT_A,
    expectedConversationId: 'chat-a',
    mode: 'full',
    autoSendAllowed: true,
    event: { eventId: 'evt-mismatch', threadId: 'mcp:t', conversationId: 'chat-a' }
  });
  assert.equal(urlMismatchResult.ok, false);
  assert.equal(urlMismatchResult.action, 'url_mismatch', 'pathname 不含 expectedConversationId 时必须返回 url_mismatch');
  assert.equal(urlMismatchResult.errorCode, 'url_mismatch');
  assert.equal(mismatchFillCalled, false, '发生 url_mismatch 时绝不允许触碰输入框或调用 fillInput');

  // 5.2) /app/<id> 手动发送带 @Local Windows Dev Mcp 消息时：仅追加一次 [cb:<id>]，不重复追加、不破坏 @ 提及，且不追加到 [T3回调]
  const mentionChip = { tagName: 'SPAN', className: 'tool-mention-chip', textContent: '@Local Windows Dev Mcp' };
  const textBodyNode = { nodeType: 3, textContent: ' 请帮我新建任务' };
  const anchorComposer = {
    tagName: 'DIV',
    isConnected: true,
    children: [mentionChip, textBodyNode],
    dispatchedEvents: [],
    get textContent() {
      return this.children.map((c) => c.textContent || '').join('');
    },
    get innerText() {
      return this.textContent;
    },
    focus() {},
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    dispatchEvent(evt) {
      this.dispatchedEvents.push(evt.type || 'input');
      return true;
    }
  };
  const anchorContext = loadFns(
    [
      'sanitizeVisibleInputText',
      'getInputText',
      'isExtensionCallbackMessage',
      'hasCallbackAnchorTag',
      'shouldAppendCallbackAnchor',
      'appendCallbackAnchorToInput'
    ],
    {
      window: { getSelection: () => null },
      document: {
        createTextNode: (text) => ({ nodeType: 3, textContent: text }),
        execCommand: () => false
      },
      Event: function Event(type) { this.type = type; },
      setNativeValue: () => {}
    }
  );
  const firstAppend = anchorContext.appendCallbackAnchorToInput(anchorComposer, '08894afcab724d23', { enabled: true });
  assert.equal(firstAppend.appended, true);
  assert.equal(anchorComposer.children[0], mentionChip, '追加 [cb:<id>] 绝不能破坏原有的 @ 提及节点');
  assert.equal(mentionChip.textContent, '@Local Windows Dev Mcp');
  assert.match(anchorComposer.textContent, /^@Local Windows Dev Mcp 请帮我新建任务\n\[cb:08894afcab724d23\]$/);
  const secondAppend = anchorContext.appendCallbackAnchorToInput(anchorComposer, '08894afcab724d23', { enabled: true });
  assert.equal(secondAppend.appended, false, '已有 [cb:<id>] 时绝不允许重复追加');
  assert.equal((anchorComposer.textContent.match(/\[cb:/gi) || []).length, 1);
  assert.equal(
    anchorContext.shouldAppendCallbackAnchor('@Local Windows Dev Mcp [T3回调][COMPLETED] 线程完成', '08894afcab724d23', { enabled: true }),
    false,
    '[T3回调] 消息绝不允许附带 [cb:<id>]'
  );
  assert.equal(
    anchorContext.shouldAppendCallbackAnchor('@Local Windows Dev Mcp 请执行', '08894afcab724d23', { enabled: false }),
    false,
    '弹窗关闭开关时不得自动追加 [cb:<id>]'
  );

  // 6) 队列去重/消费保障依然有效。
  let list = pending.claimPendingCallback([{
    id: 'item-1', threadId: 'mcp:t', runId: 'run-1', targetChatUrl: CHAT_A
  }], { id: 'item-1', threadId: 'mcp:t', runId: 'run-1' }, 1000).list;
  assert.equal(list[0].inFlightAt, 1000);
  const duplicate = pending.claimPendingCallback(list, { id: 'item-1', threadId: 'mcp:t', runId: 'run-1' }, 1001);
  assert.equal(duplicate.claimed, false);
  const consumed = pending.consumePendingCallback(list, [], { id: 'item-1', threadId: 'mcp:t', runId: 'run-1' });
  assert.equal(consumed.remaining.length, 0);
  assert.equal(pending.isConsumed(consumed.consumedKeys, { id: 'item-1', threadId: 'mcp:t', runId: 'run-1' }), true);

  console.log('switch-fill-send regression passed: live payload, send wait, chip match, atomic fillInput, failure cleanup, e2e no-concatenation, draft protection');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
