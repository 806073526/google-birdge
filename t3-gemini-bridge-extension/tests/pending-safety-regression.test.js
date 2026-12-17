const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionDir = path.resolve(__dirname, '..');
const routeQueue = require('../route-queue-core.js');
const pending = require('../pending-consumption-core.js');
const mention = require('../mention-prefix.js');
const backgroundSource = fs.readFileSync(path.join(extensionDir, 'background.js'), 'utf8');
const contentSource = fs.readFileSync(path.join(extensionDir, 'content.js'), 'utf8');

const CHAT_BOUND = 'https://gemini.google.com/app/bound-chat';
const CHAT_OTHER = 'https://gemini.google.com/app/unrelated-chat';

// 1) local-test 必须走绑定目标会话校验，不得回退到当前实时会话 URL。
assert.match(backgroundSource, /function rejectLocalTestForUnboundTarget/);
assert.match(backgroundSource, /threadId === 'local-test'[\s\S]{0,400}rejectLocalTestForUnboundTarget/);
assert.match(backgroundSource, /const targetChat = resolveTargetChat\(/);
assert.doesNotMatch(
  backgroundSource,
  /event\.threadId === 'local-test'[\s\S]{0,160}(?:liveUrl|currentLiveUrl)[\s\S]{0,80}targetChatUrl\s*=/,
  'local-test 不得把当前实时 URL 当作目标会话'
);

// 2) 队列 payload 必须统一经过 mention 前缀拼装，不允许绕过直接发裸正文。
assert.match(backgroundSource, /function withLiveMention/);
assert.match(backgroundSource, /const callbackText = withLiveMention\(settings, buildCallbackText\(event\)\)/);
assert.match(backgroundSource, /const basePayload = buildLivePayload\(event, settings, counts, targetChat\.targetChatUrl\)/);
assert.match(backgroundSource, /fromBackgroundQueue: true/);
assert.equal(
  mention.withMention('Local Windows Dev Mcp', '[T3回调][COMPLETED] 完成'),
  '@Local Windows Dev Mcp [T3回调][COMPLETED] 完成'
);

// 3) 队列去重 / 消费后必须出队且永久去重，同一记录不得再次触发。
const baseItem = {
  id: 'pending-1', threadId: 'mcp:t1', runId: 'run-1', title: '任务 1',
  targetChatUrl: CHAT_BOUND, targetChatId: 'bound-chat',
  payload: { event: { eventId: 'evt-1', threadId: 'mcp:t1', runId: 'run-1' } }
};
let list = routeQueue.upsertPendingCallback([], baseItem);
assert.equal(list.length, 1);
list = routeQueue.upsertPendingCallback(list, { ...baseItem, id: 'pending-2', title: '重复投递' });
assert.equal(list.length, 1, '(threadId, runId) 相同必须去重');
assert.equal(list[0].id, 'pending-1', '去重时保留原 id');

const claim = pending.claimPendingCallback(list, { id: 'pending-1', threadId: 'mcp:t1', runId: 'run-1' });
assert.equal(claim.claimed, true);
assert.equal(pending.isInFlight(claim.item), true);
const blockedClaim = pending.claimPendingCallback(claim.list, { id: 'pending-1', threadId: 'mcp:t1', runId: 'run-1' });
assert.equal(blockedClaim.claimed, false, 'in-flight 记录不可被二次认领');
assert.equal(blockedClaim.reason, 'in-flight');

const consumed = pending.consumePendingCallback(claim.list, [], claim.item);
assert.equal(consumed.remaining.length, 0, '发送成功后队列项必须移除');
assert.equal(pending.isConsumed(consumed.consumedKeys, baseItem), true, '消费后必须永久去重');
assert.equal(
  pending.removeLocalTestPending([
    { id: 'lt-1', threadId: 'local-test' },
    { id: 'real-1', threadId: 'mcp:t1' }
  ]).removed,
  1,
  'local-test 残留项必须可清理'
);
assert.equal(pending.isTargetChatMatch(CHAT_BOUND, CHAT_OTHER), false);
assert.equal(pending.isTargetChatMatch(CHAT_BOUND, 'https://gemini.google.com/u/0/app/bound-chat'), true);

// 4) 发送锁：忙碌/草稿/拒绝不得留下锁；发送尝试后保留短 TTL 防重复点击；队列重试不被误记为已处理。
assert.match(contentSource, /if \(processing\)[\s\S]{0,300}action: 'queued'/);
assert.match(contentSource, /const claimedKey = shouldClaimSend \? `t3-inflight-send:\$\{sendOnceKey\}` : ''/);
assert.match(contentSource, /let durableClaimKey = '';[\s\S]{0,200}let sendAttempted = false;/);
assert.match(contentSource, /if \(durableClaimKey && !sendConfirmed && sendAttempted\)/);
assert.match(contentSource, /else if \(durableClaimKey && !sendConfirmed\)[\s\S]{0,400}chrome\.storage\.local\.remove\(durableClaimKey\)/);
assert.match(contentSource, /INFLIGHT_SEND_LOCK_TTL_MS = 15000/);
assert.match(contentSource, /Do not remember a transiently queued callback as processed/);

// 5) content.js 写入前必须硬校验目标 URL 与非空草稿，且清理旧线程互相打架的临时补丁。
assert.match(contentSource, /if \(!targetChatUrl \|\| !isCurrentChatTarget\(targetChatUrl\)\)[\s\S]{0,300}rejected-target/);
assert.match(
  contentSource,
  /if \(hasBlockingDraftInput\(currentInput\)\)[\s\S]{0,400}rejected-draft/,
  '存在任何非空草稿时必须坚决拦截，绝不允许绕过或覆盖用户输入'
);
assert.doesNotMatch(
  contentSource,
  /t3ProgrammaticPendingDraft|T3_PDRAFT_STORAGE_KEY|isProgrammaticPendingDraft|isSameAsOutgoingDraft/,
  '不应保留互相打架的临时草稿绕过补丁'
);

console.log('pending-safety regression passed: local-test target guard, mention prefix, dedupe/consume, send-lock lifecycle, hard target/draft guards');
