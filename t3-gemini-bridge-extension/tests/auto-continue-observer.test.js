const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const rules = require('../auto-continue-rules.js');
const observer = require('../content-observer.js');
const mention = require('../mention-prefix.js');

const extensionDir = path.resolve(__dirname, '..');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');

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

// 1) 页面上已有历史消息建立基线后，不应再次触发
const realQuote = '已完成前半段目录盘点与依赖核对，剩余文件修改与验证步骤尚未执行。本轮工具调用次数已用尽，请回复「继续」以接续执行剩余步骤。';
const toolName = 'Local Windows Dev Mcp';
const oldHistory = new Set([rules.createAssistantFingerprint(realQuote)]);
assert.equal(
  observer.isNewAssistantFingerprint(rules.createAssistantFingerprint(realQuote), oldHistory, ''),
  false,
  '刷新页面后已有的历史消息不得触发'
);

// 2) 新出现的最后一条助手消息，即使只有 0.5 秒生成时间也能命中
const fastReply = '目录盘点完成。本轮工具调用次数已用尽，请回复「继续」以接续执行剩余步骤。';
const realSimulation = [
  '【实弹模拟测试 1/2：场景 A（步数/工具调用上限）】',
  '',
  '已完成前半段目录盘点与依赖核对，剩余文件修改与验证步骤尚未执行。本轮工具调用次数已用尽，请回复「继续」以接续执行剩余步骤。'
].join('\n');
assert.equal(rules.evaluateAutoContinueTail(realSimulation).match, true, '带标题与空行的实弹消息必须命中');
assert.equal(rules.evaluateAutoContinueTail(realSimulation).scenario, 'A');
assert.equal(
  observer.isNewAssistantFingerprint(rules.createAssistantFingerprint(fastReply), oldHistory, ''),
  true
);
assert.equal(rules.evaluateAutoContinueTail(fastReply).match, true);
assert.equal(rules.evaluateAutoContinueTail(fastReply).scenario, 'A');

// 3) 同一条助手回复的指纹只能触发一次
const fp = rules.createAssistantFingerprint(fastReply);
assert.equal(observer.isNewAssistantFingerprint(fp, oldHistory, fp), false);
const afterHistory = new Set([...oldHistory, fp]);
assert.equal(observer.isNewAssistantFingerprint(fp, afterHistory, ''), false);

// 4) 文本在 800ms 内保持稳定，才视为生成结束
assert.equal(observer.stableWithinWindow([{ at: 0, signature: 'a' }], 900), false);
assert.equal(
  observer.stableWithinWindow([{ at: 0, signature: 'growing' }, { at: 900, signature: 'growing' }], 900),
  true
);
assert.equal(
  observer.stableWithinWindow([{ at: 0, signature: 'growing' }, { at: 900, signature: 'final' }], 900),
  false
);

// 5) 场景 A 自动续跑拼接 @ 前缀
assert.equal(
  mention.withMention('Local Windows Dev Mcp', rules.evaluateAutoContinueTail(realQuote).actionText),
  '@Local Windows Dev Mcp 继续'
);

// 6) 场景 B 自动重挂拼接 @ 前缀
const scenarioB = rules.evaluateAutoContinueTail('Local Windows Dev Mcp 未注册，工具列表里已经没有该工具。', {
  toolName: 'Local Windows Dev Mcp'
});
assert.equal(scenarioB.match, true);
assert.equal(scenarioB.scenario, 'B');
assert.equal(
  mention.withMention('Local Windows Dev Mcp', scenarioB.actionText),
  '@Local Windows Dev Mcp 再试一次，继续完成任务'
);

// 7) 服务端离线/网络故障绝不自动重试
for (const text of [
  'Local Windows Dev Mcp not-found：502 Bad Gateway',
  '本机开发 MCP 未注册，frpc 隧道断了',
  'Local Windows Dev Mcp 找不到工具，进程挂了'
]) {
  const result = rules.evaluateAutoContinueTail(text, { toolName: 'Local Windows Dev Mcp' });
  assert.equal(result.match, false, `故障场景不应触发：${text}`);
}

// 8) 普通询问与方案选择绝不误触发
for (const text of [
  '你要不要我继续？',
  '请选择方案 A 还是方案 B？',
  '已达到工具调用上限，请选择方案1还是方案2。',
  'Local Windows Dev Mcp not-found，要不要我再试一次？'
]) {
  const result = rules.evaluateAutoContinueTail(text, { toolName: 'Local Windows Dev Mcp' });
  assert.equal(result.match, false, `普通对话不应触发：${text} -> ${JSON.stringify(result)}`);
}

// 9) 优先选择真实的 Gemini 内容节点；即使旧选择器节点更多，也不能误选
const queryMap = {
  'model-response [id^="model-response-message-content"]': [],
  '[id^="model-response-message-content"]': [],
  'model-response message-content .markdown': [],
  'model-response message-content': [],
  'model-response .model-response-text': [],
  'model-response': [],
  'message-content': [
    { id: 'old-1', text: '旧消息1' },
    { id: 'old-2', text: '旧消息2' },
    { id: 'old-3', text: '旧消息3' }
  ],
  '.response-container .response-content': [
    { id: 'thought-wrapper', text: '思考摘要' },
    { id: 'answer', text: realSimulation }
  ]
};
const selected = observer.selectMessageNodes(
  [
    'model-response [id^="model-response-message-content"]',
    '[id^="model-response-message-content"]',
    'model-response message-content .markdown',
    'model-response message-content',
    'model-response .model-response-text',
    'model-response',
    '.response-container .response-content',
    'message-content'
  ],
  (selector) => queryMap[selector] || [],
  () => true
);
assert.equal(selected.length, 2, '应选择最先命中的真实回复节点集合，而不是节点数最多的旧选择器');
assert.equal(selected[selected.length - 1].text, realSimulation);

// 10) 重建后新回复仍可识别，基线外的新节点不会因旧节点同样文本被吞掉
const rebuiltFp = rules.createAssistantFingerprint(realSimulation);
assert.equal(observer.isNewAssistantFingerprint(rebuiltFp, new Set(), ''), true);
assert.equal(
  observer.selectMessageNodes(['[id^="model-response-message-content"]'], () => [{ id: 'r1' }], () => true).length,
  1
);

// 11) 自动续跑浮条与 toast 内的“取消”按钮不能被误判为确认卡片
assert.equal(
  observer.isConfirmationActionLabel('取消', { inDialog: false }),
  false,
  '页面普通取消按钮不应被当作权限/确认卡片'
);
assert.equal(observer.isConfirmationActionLabel('确认', { inDialog: false }), false);
assert.equal(observer.isConfirmationActionLabel('取消', { inDialog: true }), true, '真实对话框内的取消按钮仍需拦停');
assert.equal(observer.isConfirmationActionLabel('批准', { inDialog: false }), true);
assert.equal(observer.isConfirmationActionLabel('Allow once', { inDialog: false }), true);
assert.equal(observer.isConfirmationActionLabel('Reject', { inDialog: false }), true);

// 12) 选择器元数据与末尾 80 字预览
const selectedWithMeta = observer.selectMessageNodesWithMeta(
  ['model-response [id^="model-response-message-content"]', 'message-content'],
  (selector) => (selector === 'message-content' ? [{ id: 'old-1' }] : []),
  () => true
);
assert.equal(selectedWithMeta.selector, 'message-content');
const tail80 = rules.normalizeText(realSimulation).slice(-80);
assert.equal(tail80.includes('请回复「继续」'), true);
assert.equal(tail80.length <= 80, true);

// 13) 19:58:44 真实重复触发回归：最后一条正常短回复不得与上一条场景 B 助手消息拼接后再次命中
const scenarioBDone = '已尝试重新挂载工具，但当前会话中 Local Windows Dev Mcp 工具列表里已经没有该工具，工具调用处于未注册状态，暂时无法继续执行本地操作。';
const normalShortReply = '场景 A 和场景 B 复测全部通过！ 两条自动指令都带 @Local Windows Dev Mcp 前缀按预期回传了，触发速度很稳定。';
const oldCombinedText = `找不到工具，工具列表里已经没有 Local Windows Dev Mcp，无法继续执行本地操作。 ${normalShortReply}`;
assert.equal(
  rules.evaluateAutoContinueTail(oldCombinedText, { toolName }).match,
  true,
  '旧拼接文本确实会误命中场景 B（复现旧行为）'
);
assert.equal(
  rules.evaluateAutoContinueTail(normalShortReply, { toolName }).match,
  false,
  '独立的新短回复不得再次命中场景 B'
);

// 14) 最新助手消息必须位于最后一条用户消息之后，且历史旧消息不可回退触发
assert.equal(
  observer.isLatestAssistantAfterLastUser(8, 7),
  true,
  '助手轮次在用户消息之后才允许触发'
);
assert.equal(
  observer.isLatestAssistantAfterLastUser(4, 7),
  false,
  '助手轮次早于最后一条用户消息属于历史旧消息，不得回退匹配'
);
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: false,
    latestFingerprint: rules.createAssistantFingerprint(normalShortReply),
    lastEvaluatedFingerprint: rules.createAssistantFingerprint(scenarioBDone),
    history: new Set([rules.createAssistantFingerprint(scenarioBDone)]),
    stoppedGenerating: true,
    latestIsAfterLastUser: true
  }),
  true,
  '新出现的正常短回复需要进入规则评估（评估结果应为 no-match）'
);
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: true,
    latestFingerprint: rules.createAssistantFingerprint(scenarioBDone),
    lastEvaluatedFingerprint: '',
    history: new Set(),
    stoppedGenerating: false,
    latestIsAfterLastUser: true
  }),
  false,
  '流式生成中不得评估并回退触发上一条旧助手消息'
);
assert.equal(
  observer.isStaleAssistantFallback({ combinedWithPrevious: true }),
  true,
  '任何“拼接上一条旧助手消息”的回退都必须被拒绝'
);
assert.equal(
  observer.isStaleAssistantFallback({ latestIsHistorical: true }),
  true,
  '历史旧助手消息必须被拒绝'
);
assert.equal(
  observer.isStaleAssistantFallback({ combinedWithPrevious: false, latestIsHistorical: false, generating: true, unstable: true }),
  true,
  '流式中间态不稳定时不得回退评估'
);

// Gemini 真实 DOM 中 user-query 与 model-response 不一定同级，不能比较各自父容器的子索引；
// isNodeAfterLastUser 基于 compareDocumentPosition，跨层级也能正确判断先后顺序。
// compareDocumentPosition 的返回值描述参数（lastUserNode）相对接收者（latestNode）的位置：
// 若返回 DOCUMENT_POSITION_PRECEDING (2)，说明用户节点在助手节点之前 -> 助手在用户之后。
const assistantAfterUser = () => ({ compareDocumentPosition: () => 2 }); // arg user PRECEDING receiver assistant
const assistantBeforeUser = () => ({ compareDocumentPosition: () => 4 }); // arg user FOLLOWING receiver assistant
assert.equal(
  observer.isNodeAfterLastUser(assistantAfterUser(), { tagName: 'USER-QUERY' }),
  true,
  '助手节点在最后用户消息之后应允许评估'
);
assert.equal(
  observer.isNodeAfterLastUser(assistantBeforeUser(), { tagName: 'USER-QUERY' }),
  false,
  '助手节点在最后用户消息之前才拦截'
);
assert.equal(
  observer.isNodeAfterLastUser(assistantAfterUser(), null),
  true,
  '页面没有可识别的用户消息节点时不得误拦截'
);
assert.equal(
  observer.isNodeAfterLastUser({ compareDocumentPosition: () => 0 }, { tagName: 'USER-QUERY' }),
  false,
  '同一节点不算位于用户消息之后'
);
const userInside = { tagName: 'USER-QUERY' };
assert.equal(
  observer.isNodeAfterLastUser(
    { contains: (other) => other === userInside, compareDocumentPosition: () => 2 },
    userInside
  ),
  false,
  '助手容器包含用户节点时不算位于用户消息之后'
);

// 16) isStopButtonDescriptor 精确识别生成态停止按钮，避免把普通按钮误判为“正在生成”
assert.equal(observer.isStopButtonDescriptor({ ariaLabel: 'Stop response' }), true);
assert.equal(observer.isStopButtonDescriptor({ ariaLabel: '停止回答' }), true);
assert.equal(observer.isStopButtonDescriptor({ testId: 'stop-button' }), true);
assert.equal(observer.isStopButtonDescriptor({ className: 'fab stop-button' }), true);
assert.equal(observer.isStopButtonDescriptor({ ariaLabel: 'Open stopwatch' }), false, '含 stop 子串的普通按钮不得误判');
assert.equal(observer.isStopButtonDescriptor({ ariaLabel: 'Upload file' }), false);
assert.equal(observer.isStopButtonDescriptor({ ariaLabel: '发送' }), false);
assert.equal(observer.isStopButtonDescriptor({ text: '停止' }), true);
assert.equal(observer.isStopButtonDescriptor({ text: '停止思考过程并查看详细说明' }), false);

// 17) 轮次跟踪器：历史节点不触发；新 DOM 节点即使同文案也必须触发一次；
// 同一节点同指纹不重复；同一用户消息轮次内同指纹不回退重复触发。
const tracker = observer.createAssistantTurnTracker();
const historyTurn = {};
const historyNode = {};
const historyFp = rules.createAssistantFingerprint(realQuote);
tracker.captureBaseline([{ node: historyNode, fingerprint: historyFp }]);
assert.equal(
  tracker.checkCandidate({ node: historyNode, fingerprint: historyFp, lastUserNode: historyTurn, isAfterLastUser: true }).eligible,
  false,
  '初始化基线里的历史节点不得触发'
);
assert.equal(
  tracker.checkCandidate({ node: historyNode, fingerprint: historyFp, lastUserNode: historyTurn, isAfterLastUser: false }).reason,
  'before-last-user',
  '位于最后用户消息之前的助手节点必须被拦截'
);
assert.equal(
  tracker.checkCandidate({ node: historyNode, fingerprint: historyFp, lastUserNode: historyTurn, isAfterLastUser: true, generating: true }).reason,
  'generating',
  '流式生成中不得评估'
);

// 同一对话里用户再次发送测试消息后，Gemini 渲染一个新节点（同文案场景 A）
const newTurnUserNode = {};
const newAssistantNode = {};
const sameQuoteFp = rules.createAssistantFingerprint(realQuote);
assert.equal(
  tracker.checkCandidate({
    node: newAssistantNode,
    fingerprint: sameQuoteFp,
    lastUserNode: newTurnUserNode,
    isAfterLastUser: true,
    generating: false
  }).eligible,
  true,
  '新消息节点/新轮次的同文案回复必须允许进入规则评估，不得被历史文本指纹拦截'
);
tracker.markProcessed(newAssistantNode, sameQuoteFp, newTurnUserNode);
assert.equal(
  tracker.checkCandidate({
    node: newAssistantNode,
    fingerprint: sameQuoteFp,
    lastUserNode: newTurnUserNode,
    isAfterLastUser: true
  }).reason,
  'same-node-same-fingerprint',
  '同一节点同指纹只评估一次，DOM 抖动不得再次触发'
);
// 同一轮次里重新渲染成另一个节点但文本相同，也不能再次触发（防止回退/重挂导致连发）
assert.equal(
  tracker.checkCandidate({
    node: {},
    fingerprint: sameQuoteFp,
    lastUserNode: newTurnUserNode,
    isAfterLastUser: true
  }).reason,
  'same-turn-same-fingerprint',
  '同一用户轮次的同指纹重渲染不得重复触发'
);
// 新用户消息轮次、新的助手节点，同文案必须再次触发
assert.equal(
  tracker.checkCandidate({
    node: {},
    fingerprint: sameQuoteFp,
    lastUserNode: {},
    isAfterLastUser: true
  }).eligible,
  true,
  '新的用户轮次中同文案再次回复必须正常触发'
);
// 同一节点内容从流式中间态变为最终文本时，指纹变化允许评估最终态
assert.equal(
  tracker.checkCandidate({
    node: newAssistantNode,
    fingerprint: rules.createAssistantFingerprint(`${realQuote} 补充说明。`),
    lastUserNode: newTurnUserNode,
    isAfterLastUser: true
  }).eligible,
  true,
  '同一节点最终文本变化后（与已处理指纹不同）应允许评估'
);

// 18) isLatestAssistantTurnEligible 语义与新轮次规则一致
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: false,
    latestFingerprint: sameQuoteFp,
    lastEvaluatedFingerprint: sameQuoteFp,
    latestNodeKey: 'new-node-1',
    lastNodeKey: 'old-node-0',
    latestIsAfterLastUser: true,
    latestIsOnLatestTurn: true
  }),
  true,
  '新节点/新轮次同指纹应 eligible=true'
);
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: false,
    latestFingerprint: sameQuoteFp,
    lastEvaluatedFingerprint: sameQuoteFp,
    latestNodeKey: 'same-node-1',
    lastNodeKey: 'same-node-1',
    latestIsAfterLastUser: true
  }),
  false,
  '同节点同指纹必须被去重'
);
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: false,
    latestFingerprint: sameQuoteFp,
    latestIsAfterLastUser: true,
    sameNodeProcessedSameFingerprint: true
  }),
  false,
  '同一节点已处理同指纹不应重复'
);
assert.equal(
  observer.isLatestAssistantTurnEligible({
    generating: false,
    latestFingerprint: sameQuoteFp,
    latestIsAfterLastUser: true,
    latestIsHistorical: true
  }),
  false,
  '历史节点必须拦截'
);

// 连续场景 B 触发后，助手回复正常短文本只做一次 no-match 评估，不能把上一条旧消息再拼进来触发
const priorTriggeredB = rules.createAssistantFingerprint(`找不到工具，工具列表里已经没有 Local Windows Dev Mcp，无法继续执行本地操作。 ${normalShortReply}`);
const normalReplyFingerprint = rules.createAssistantFingerprint(normalShortReply);
const afterBTurnHistory = new Set([priorTriggeredB, normalReplyFingerprint]);
assert.equal(
  rules.evaluateAutoContinueTail(normalShortReply, { toolName }).match,
  false,
  '场景 B 之后助手回复的正常短文本必须不命中任何自动续跑规则'
);
assert.equal(
  observer.isNewAssistantFingerprint(normalReplyFingerprint, afterBTurnHistory, ''),
  false,
  '正常短回复一经评估后也应留在去重集合中，后续 DOM 变化不能再次触发'
);

// 15) 已处理指纹集合保留最近多条，不因流式中间态或新短回复覆盖而丢失
const preservedHistory = new Set([
  rules.createAssistantFingerprint(realQuote),
  rules.createAssistantFingerprint(scenarioBDone),
  rules.createAssistantFingerprint(normalShortReply)
]);
for (const fpItem of [
  rules.createAssistantFingerprint(realQuote),
  rules.createAssistantFingerprint(scenarioBDone),
  rules.createAssistantFingerprint(normalShortReply)
]) {
  assert.equal(
    observer.isNewAssistantFingerprint(fpItem, preservedHistory, ''),
    false,
    '历史已处理指纹集合中的任意一条都应保持去重'
  );
}

// 16) DOM 诊断辅助函数：候选选择器计数与节点祖先链摘要
const diagNodesBySelector = {
  'model-response [id^="model-response-message-content"]': [],
  'model-response': [
    { tagName: 'MODEL-RESPONSE', id: '', className: 'x1abc', parentNode: { tagName: 'MAIN', id: 'main', parentNode: null } }
  ],
  'response-container': [
    { tagName: 'RESPONSE-CONTAINER', id: 'rc-1', className: 'outer', parentNode: null }
  ]
};
const diagCounts = observer.countSelectorMatches(
  Object.keys(diagNodesBySelector),
  (selector) => diagNodesBySelector[selector] || [],
  () => true
);
assert.deepEqual(
  diagCounts.map((row) => [row.selector, row.rawCount, row.visibleCount, row.acceptedCount]),
  [
    ['model-response [id^="model-response-message-content"]', 0, 0, 0],
    ['model-response', 1, 1, 1],
    ['response-container', 1, 1, 1]
  ]
);
assert.equal(observer.describeNodeChain(diagNodesBySelector['model-response'][0], 3)[0].tagName, 'model-response');
assert.equal(observer.describeNodeChain(diagNodesBySelector['model-response'][0], 3)[1].tagName, 'main');
assert.equal(observer.describeNodeChain(diagNodesBySelector['model-response'][0], 3)[1].id, 'main');

assert.match(backgroundSource, /autoContinueStreak:\s*autoContinue\.streak/);
assert.match(backgroundSource, /autoContinueLast:\s*autoContinue\.last/);
assert.match(backgroundSource, /assistantDom:\s*liveTabStatus\.assistantDom \|\| null/);
assert.match(backgroundSource, /includeDom:\s*true/);

// 17) 新版 Gemini Web DOM（2026-12 实测）：
// 助手回复 = section[data-test-id="model-response"] 内的 [data-model-response-turn-id]；
// 用户消息 = section[data-test-id="user-query"]；旧版 model-response/user-query 元素已不存在。
let fakeDocumentRoot = null;

function makeFakeEl(tag, attrs = {}, text = '') {
  const el = {
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    id: attrs.id || '',
    className: attrs.class || '',
    isConnected: true,
    parentElement: null,
    parentNode: null,
    children: [],
    innerText: text,
    textContent: text,
    attrs,
    getClientRects: () => [{ width: 10, height: 10 }],
    getAttribute: (name) => (name in attrs ? String(attrs[name]) : null),
    hasAttribute: (name) => name in attrs,
    matches: (selector) => fakeMatches(el, selector),
    closest: (selector) => fakeClosest(el, selector),
    contains: (other) => fakeContains(el, other),
    compareDocumentPosition: (other) => fakeCompareDocumentPosition(el, other),
    querySelectorAll: (selector) => {
      const nodes = fakeQuery(el, selector);
      const proxy = {
        forEach: (fn) => nodes.forEach((item) => fn({
          remove: () => {
            if (item.parentElement) {
              item.parentElement.children = item.parentElement.children.filter((child) => child !== item);
            }
          }
        }))
      };
      return proxy;
    },
    cloneNode: () => {
      const clone = makeFakeEl(tag, { ...attrs }, text);
      clone.children = el.children.map((child) => child.cloneNode(true));
      return clone;
    }
  };
  return el;
}

function fakeContains(parent, child) {
  let current = child;
  while (current) {
    if (current === parent) return true;
    current = current.parentElement;
  }
  return false;
}

function fakeDocumentOrder() {
  const ordered = [];
  const walk = (node) => {
    ordered.push(node);
    for (const child of node.children || []) walk(child);
  };
  if (fakeDocumentRoot) walk(fakeDocumentRoot);
  return ordered;
}

function fakeCompareDocumentPosition(node, other) {
  const order = fakeDocumentOrder();
  const ownIndex = order.indexOf(node);
  const otherIndex = order.indexOf(other);
  if (ownIndex === -1 || otherIndex === -1) return 1;
  if (ownIndex === otherIndex) return 0;
  if (fakeContains(node, other)) return 20;
  if (fakeContains(other, node)) return 10;
  return otherIndex < ownIndex ? 2 : 4;
}

function fakeMatchOne(el, selector) {
  const s = String(selector || '').trim();
  const tagMatch = /^([a-z0-9-]+)/i.exec(s);
  let attrPart = s.slice(tagMatch ? tagMatch[0].length : 0);
  if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
  if (!attrPart) return true;
  const negated = attrPart.startsWith(':not(');
  if (negated) attrPart = attrPart.slice(5, -1).trim();
  const attrMatch = /^\[([a-z0-9_-]+)(\^?=)?["']?([^"'\]]*)["']?\]$/i.exec(attrPart);
  if (!attrMatch) return false;
  const [, attrName, operator, attrValue] = attrMatch;
  const actual = el.getAttribute(attrName);
  if (!operator) return negated ? actual === null : actual !== null;
  const matched = operator === '^='
    ? String(actual || '').startsWith(attrValue)
    : String(actual || '') === attrValue;
  return negated ? !matched : matched;
}

function fakeMatches(el, selector) {
  return String(selector || '').split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!fakeMatchOne(el, tokens[tokens.length - 1])) return false;
    let ancestor = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      while (ancestor && !fakeMatchOne(ancestor, tokens[i])) ancestor = ancestor.parentElement;
      if (!ancestor) return false;
      ancestor = ancestor.parentElement;
    }
    return true;
  });
}

function fakeClosest(el, selector) {
  let current = el;
  while (current) {
    if (fakeMatches(current, selector)) return current;
    current = current.parentElement;
  }
  return null;
}

function fakeQuery(root, selector) {
  const out = [];
  const walk = (node) => {
    if (fakeMatches(node, selector)) out.push(node);
    for (const child of node.children || []) walk(child);
  };
  for (const child of root.children || []) walk(child);
  return out;
}

function appendFake(parent, child) {
  child.parentElement = parent;
  child.parentNode = parent;
  parent.children.push(child);
  return child;
}

const fakeChatRoot = makeFakeEl('DIV', { id: 'chat' });
fakeDocumentRoot = fakeChatRoot;
const fakeOldUser = appendFake(fakeChatRoot, makeFakeEl('SECTION', { 'data-test-id': 'user-query' }, '第一轮问题'));
const fakeOldModel = appendFake(fakeChatRoot, makeFakeEl('SECTION', { 'data-test-id': 'model-response' }, '第一轮回复'));
appendFake(fakeOldModel, makeFakeEl('DIV', { 'data-model-response-turn-id': 'r_old_1' }, '第一轮回复'));
const fakeLatestExchange = appendFake(fakeChatRoot, makeFakeEl('DIV', { id: 'exchange2', 'data-testid': 'latest-turn-exchange' }));
const fakeUser = appendFake(fakeLatestExchange, makeFakeEl('SECTION', { 'data-test-id': 'user-query' }, '@Local Windows Dev Mcp 继续'));
const fakeModel = appendFake(fakeLatestExchange, makeFakeEl('SECTION', { 'data-test-id': 'model-response', 'data-turn-status': 'settled' }, '第二轮回复'));
appendFake(fakeModel, makeFakeEl('DIV', { 'data-testid': 'spark-thinking-steps' }, '思考中'));
const fakeContent = appendFake(fakeModel, makeFakeEl('DIV', { 'data-model-response-turn-id': 'r_new_2' }, '本轮工具调用次数已用尽，请回复「继续」以接续执行剩余步骤。'));
appendFake(fakeModel, makeFakeEl('DIV', { 'data-testid': 'chat-response-action-bar', role: 'toolbar' }, 'thumb_up thumb_down'));
const fakeDoc = { querySelectorAll: (selector) => fakeQuery(fakeChatRoot, selector) };
const context = {
  document: fakeDoc,
  location: { href: 'https://gemini.google.com/app/91800bc332fd2039' },
  Node: { DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4 },
  observerHelpers: observer,
  rules,
  getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  lastMatchedSelector: ''
};
const functionNames = [
  'findLastUserMessageNode',
  'isLatestAssistantAfterLastUser',
  'isNodeAfterLastUserFallback',
  'isAssistantMessageCandidate',
  'collectAssistantMessageSelection',
  'getAssistantNodeDiagnostics',
  'getAssistantMessageText',
  'getAssistantNodeKey',
  'getAssistantParentTurnNode'
];
const turnSelectorSource = contentSource.match(/const ASSISTANT_TURN_SELECTOR = \[[\s\S]*?\]\.join\([^)]*\);/);
const userSelectorSource = contentSource.match(/const USER_TURN_SELECTOR = \[[\s\S]*?\]\.join\([^)]*\);/);
const assistantSelectorsSource = contentSource.match(/const ASSISTANT_MESSAGE_SELECTORS = \[[\s\S]*?\];/);
assert.ok(turnSelectorSource && userSelectorSource && assistantSelectorsSource);
const contentCode = [
  turnSelectorSource[0],
  userSelectorSource[0],
  assistantSelectorsSource[0],
  'function isVisible(el) { return Boolean(el && el.isConnected && el.getClientRects().length > 0); }',
  'function isAutoContinueBar() { return false; }',
  'function normalizeAutoText(value) { return String(value || "").replace(/\\s+/g, " ").trim(); }',
  'function createAssistantFingerprint(value) { return String(value); }',
  'function getTailPreview(text, max = 80) { return String(text || "").slice(-max); }',
  'let autoContinueBar = null;',
  'let assistantTurnTracker = null;',
  ...functionNames.map((name) => extractFunction(contentSource, name))
].join('\n;\n');
vm.createContext(context);
vm.runInContext(contentCode, context);

const selectedNew = context.collectAssistantMessageSelection();
assert.equal(selectedNew.selector, 'section[data-test-id="model-response"]');
assert.equal(selectedNew.nodes.length, 2);
assert.equal(selectedNew.nodes[1], fakeModel);
assert.equal(context.isLatestAssistantAfterLastUser(selectedNew.nodes[1]), true);
assert.equal(context.isLatestAssistantAfterLastUser(fakeOldModel.children[0]), false);
assert.equal(context.getAssistantNodeKey(selectedNew.nodes[1]), 'exchange2:model-response');
assert.equal(context.getAssistantParentTurnNode(selectedNew.nodes[1]), fakeModel);
assert.equal(context.getAssistantMessageText(selectedNew.nodes[1]), '第二轮回复');
assert.equal(context.isAssistantMessageCandidate(fakeContent), true);
assert.equal(context.isAssistantMessageCandidate(fakeModel.children[0]), false, '思考过程不得被当成助手正文');
assert.equal(context.isAssistantMessageCandidate(fakeUser), false, '用户消息不得被当成助手正文');
assert.equal(context.isAssistantMessageCandidate(fakeModel.children[2]), true, '操作栏选择器不应抢占正文首选节点');
assert.equal(fakeOldUser.textContent, '第一轮问题');
assert.equal(fakeUser.textContent, '@Local Windows Dev Mcp 继续');

const diagnostics = context.getAssistantNodeDiagnostics();
assert.equal(diagnostics.selector, 'section[data-test-id="model-response"]');
assert.equal(diagnostics.matchedNodeCount, 2);
assert.equal(diagnostics.lastUserSelector, 'user-query');
assert.equal(diagnostics.lastUserTextPreview, '@Local Windows Dev Mcp 继续');
assert.equal(diagnostics.latestIsAfterLastUser, true);
assert.match(contentSource, /lastUserSelector:/);
assert.match(contentSource, /latestIsAfterLastUser:/);

console.log('auto-continue observer passed: history baseline, fast reply, real DOM selection, own-UI confirmation guard, dedupe, stability, scenario A/B, outage and decision guards, duplicate-trigger regression, turn-boundary and streaming safeguards, fingerprint preservation');
