import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools, registerT3Tools } from '../src/tools.js';
import {
  estimateTokensFromText,
  createActiveGeminiChatStore,
  recordGeminiWebToolUsage,
  flushGeminiWebUsageWrites
} from '../src/gemini-usage-logger.js';

// 1. Token estimation checks (empty, ASCII, CJK, mixed)
assert.equal(estimateTokensFromText(''), 0);
assert.equal(estimateTokensFromText('abcd'), 1);
assert.equal(estimateTokensFromText('abcdefgh'), 2);
assert.equal(estimateTokensFromText('你好世界'), 6); // 4 CJK * 1.5 = 6
assert.ok(estimateTokensFromText('任务10896') >= 4);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-usage-logger-'));
const usageFile = path.join(tempRoot, 'nested', 'gemini-web-mcp-usage.jsonl');
const sampleFile = path.join(tempRoot, 'hello.txt');
fs.writeFileSync(sampleFile, 'hello world\n你好世界\n', 'utf8');

const config = {
  allowedRoots: [tempRoot],
  maxOutputBytes: 65536,
  magpieSkillsDir: path.join(tempRoot, 'skills'),
  magpieAllowedPrefixes: [],
  geminiWebUsageFile: usageFile,
  normalizeSourceChatId: (v) => String(v || '').trim(),
  peekDispatchContext: (args) => {
    if (args?.path) {
      return {
        sourceChatId: '08894afcab724d23',
        sourceTitle: '任务单 10871 排查',
        sourceOrigin: 'submit-queue'
      };
    }
    return { sourceChatId: '', sourceTitle: '', sourceOrigin: 'none' };
  }
};

// 2. End-to-end MCP tool call writes JSONL non-blockingly with expected fields
const server = new McpServer({ name: 'test-usage', version: '1.0.0' });
registerDevTools(server, config);
const client = new Client({ name: 'test-usage-client', version: '1.0.0' });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
await client.connect(clientTransport);

const readRes = await client.callTool({ name: 'read_file', arguments: { path: sampleFile } });
assert.ok(!readRes.isError, 'read_file should succeed');
const rootsRes = await client.callTool({ name: 'list_roots', arguments: {} });
assert.ok(!rootsRes.isError, 'list_roots should succeed');

await client.close();
await server.close();
await flushGeminiWebUsageWrites();

assert.ok(fs.existsSync(usageFile), 'JSONL usage file must be created');
const lines = fs.readFileSync(usageFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
assert.equal(lines.length, 2, 'two tool calls should produce two JSONL lines');

const first = lines[0];
assert.equal(first.toolName, 'read_file');
assert.equal(first.sessionId, '08894afcab724d23');
assert.equal(first.title, '任务单 10871 排查');
assert.ok(typeof first.tsMs === 'number' && first.tsMs > 0);
assert.ok(first.reqBytes > 0 && first.respBytes > 0);
assert.ok(first.inputEst >= 1 && first.outputEst >= 1);

const second = lines[1];
assert.equal(second.toolName, 'list_roots');
assert.equal(second.sessionId, 'gemini-web-unscoped');
assert.ok(second.reqBytes >= 0 && second.respBytes > 0);

// 3. /local/mcp (registerT3Tools) should NOT write to Gemini web usage log
const beforeCount = fs.readFileSync(usageFile, 'utf8').trim().split(/\r?\n/).length;
const localServer = new McpServer({ name: 'test-local', version: '1.0.0' });
registerT3Tools(localServer, config);
const localClient = new Client({ name: 'test-local-client', version: '1.0.0' });
const [lct, lst] = InMemoryTransport.createLinkedPair();
await localServer.connect(lst);
await localClient.connect(lct);
await localClient.callTool({ name: 't3_reply_web', arguments: { threadId: 't-1' } }).catch(() => {});
await localClient.close();
await localServer.close();
await flushGeminiWebUsageWrites();
const afterCount = fs.readFileSync(usageFile, 'utf8').trim().split(/\r?\n/).length;
assert.equal(afterCount, beforeCount, '/local/mcp must not log into gemini-web-mcp-usage.jsonl');

// 4. Silent fault tolerance when usage file path is invalid (parent is an existing file)
const badPath = path.join(sampleFile, 'cannot-create-dir', 'usage.jsonl');
recordGeminiWebToolUsage({
  toolName: 'read_file',
  args: { path: sampleFile },
  result: { content: [{ type: 'text', text: 'ok' }] },
  config: { geminiWebUsageFile: badPath }
});
await flushGeminiWebUsageWrites();

// Also verify a subsequent valid write still works after a failed write
const usageFile2 = path.join(tempRoot, 'after-error.jsonl');
recordGeminiWebToolUsage({
  toolName: 'find_files',
  args: { rootPath: tempRoot, sourceChatId: 'chat-xyz', title: '测试会话' },
  result: { content: [{ type: 'text', text: 'Found 1 file' }] },
  config: { geminiWebUsageFile: usageFile2 }
});
await flushGeminiWebUsageWrites();
assert.ok(fs.existsSync(usageFile2), 'write queue must recover after failed write');
const line2 = JSON.parse(fs.readFileSync(usageFile2, 'utf8').trim());
assert.equal(line2.sessionId, 'chat-xyz');
assert.equal(line2.title, '测试会话');
assert.equal(line2.toolName, 'find_files');

// 5. Active Gemini chat fallback (POST /local/gemini-active-chat backing store)
let fakeClock = 1798300000000;
const activeStore = createActiveGeminiChatStore({
  ttlMs: 30 * 60 * 1000,
  now: () => fakeClock
});
const stored1 = activeStore.update({
  sourceUrl: 'https://gemini.google.com/app/08894afcab724d23',
  title: '升级本地桥接服务',
  tabId: 42
});
assert.equal(stored1.chatId, '08894afcab724d23');
assert.equal(stored1.title, '升级本地桥接服务');

// Updating with generic "Google Gemini" title preserves the real title for the same chatId
const stored2 = activeStore.update({
  chatId: '08894afcab724d23',
  title: 'Google Gemini'
});
assert.equal(stored2.title, '升级本地桥接服务', '通用标题不应覆盖已同步的真实会话标题');

const usageFile3 = path.join(tempRoot, 'active-chat-fallback.jsonl');
const activeCfg = {
  geminiWebUsageFile: usageFile3,
  getActiveGeminiChat: () => activeStore.get()
};
// Tool call without explicit sourceChatId falls back to active Gemini chatId + title
recordGeminiWebToolUsage({
  toolName: 'read_file',
  args: { path: sampleFile },
  result: { content: [{ type: 'text', text: 'content' }] },
  config: activeCfg
});
// Explicit sourceChatId overrides active chat
recordGeminiWebToolUsage({
  toolName: 't3_handoff_start',
  args: { projectPath: tempRoot, message: 'hi', sourceChatId: 'other-chat-999' },
  result: { content: [{ type: 'text', text: 'started' }] },
  config: activeCfg
});
// After TTL expiry, falls back to gemini-web-unscoped
fakeClock += 31 * 60 * 1000;
assert.equal(activeStore.get(), null, '超过 TTL 后活跃会话应自动过期');
recordGeminiWebToolUsage({
  toolName: 'list_roots',
  args: {},
  result: { content: [{ type: 'text', text: 'roots' }] },
  config: activeCfg
});
await flushGeminiWebUsageWrites();

const activeLines = fs.readFileSync(usageFile3, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
assert.equal(activeLines.length, 3);
assert.equal(activeLines[0].sessionId, '08894afcab724d23');
assert.equal(activeLines[0].title, '升级本地桥接服务');
assert.equal(activeLines[1].sessionId, 'other-chat-999');
assert.equal(activeLines[1].title, '', '显式指定其他会话时不得误用活跃会话标题');
assert.equal(activeLines[2].sessionId, 'gemini-web-unscoped');

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log('gemini-usage-logger tests passed: token estimation, MCP wrapper, non-blocking JSONL append, silent fault tolerance, active chat fallback + TTL');
