const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extDir = path.resolve(__dirname, '..');
const storeSrc = fs.readFileSync(path.join(extDir, 'bridge-store.js'), 'utf8');
const contentSrc = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');

// Extract buildCallbackText for direct verification without browser chrome.* globals
const fnStart = storeSrc.indexOf('export function buildCallbackText(');
assert.ok(fnStart >= 0, 'bridge-store.js 应导出 buildCallbackText');
const bStart = storeSrc.indexOf('{', fnStart);
let depth = 0;
let fnEnd = -1;
for (let i = bStart; i < storeSrc.length; i += 1) {
  if (storeSrc[i] === '{') depth += 1;
  if (storeSrc[i] === '}') {
    depth -= 1;
    if (depth === 0) { fnEnd = i + 1; break; }
  }
}
const buildCallbackText = new Function(`${storeSrc.slice(fnStart, fnEnd).replace(/^export\s+/, '')}; return buildCallbackText;`)();

// 1) T3 event remains 100% backward-compatible
const t3Text = buildCallbackText({
  threadId: 'mcp:thread-1',
  title: '回归测试',
  status: 'completed',
  sourceChatId: '08894afcab724d23'
});
assert.equal(
  t3Text,
  '[T3回调][COMPLETED] 线程「回归测试」(threadId: mcp:thread-1, sourceChatId: 08894afcab724d23) 已完成，请通过 Local Windows Dev Mcp 查看最新结果与变更，并继续推进下一步。'
);

// 2) Orca event formats cleanly with [Orca回调] and sessionId
const orcaCompleted = buildCallbackText({
  provider: 'orca',
  threadId: 'orca:54d8156d-538f-4460-b399-d2b8cab3c252',
  sessionId: '54d8156d-538f-4460-b399-d2b8cab3c252',
  title: '技术组长',
  status: 'completed',
  sourceChatId: '08894afcab724d23'
});
assert.match(orcaCompleted, /^\[Orca回调\]\[COMPLETED\] 会话「技术组长」\(sessionId: 54d8156d-538f-4460-b399-d2b8cab3c252, sourceChatId: 08894afcab724d23\)/);
assert.match(orcaCompleted, /orca_session_show/);

const orcaFailed = buildCallbackText({
  threadId: 'orca:bot-group-member-805f',
  title: 'Evol 研发团队 · 技术组长',
  status: 'failed',
  sourceChatId: '68a6171ba989acee'
});
assert.match(orcaFailed, /^\[Orca回调\]\[FAILED\] 会话「Evol 研发团队 · 技术组长」\(sessionId: bot-group-member-805f, sourceChatId: 68a6171ba989acee\)/);

// 3) content.js treats both [T3回调] and [Orca回调] as extension callback messages (never appends [cb:<id>])
assert.match(contentSrc, /\\\[(?:T3\|Orca|\(\?:T3\|Orca\))回调\\\]/i, 'content.js isExtensionCallbackMessage 必须同时识别 [T3回调] 与 [Orca回调]');

console.log('orca callback format tests passed: T3 untouched, Orca [Orca回调] format, content.js anchor guard');
