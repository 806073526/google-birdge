import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools, registerT3Tools } from '../src/tools.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-endpoints-'));
const dataDir = path.join(tempRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const config = {
  allowedRoots: [tempRoot],
  maxOutputBytes: 65536,
  magpieSkillsDir: path.join(tempRoot, 'skills'),
  t3DataDir: dataDir,
  t3McpRunsFile: path.join(dataDir, 't3-mcp-runs.json'),
  magpieAllowedPrefixes: []
};

async function listTools(register) {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  register(server, config);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = await client.listTools();
  await client.close();
  await server.close();
  return result.tools.map((tool) => tool.name).sort();
}

const publicTools = await listTools(registerDevTools);
const localTools = await listTools(registerT3Tools);

const schemaServer = new McpServer({ name: 'test-schema', version: '1.0.0' });
registerDevTools(schemaServer, config);
const schemaClient = new Client({ name: 'test-client-schema', version: '1.0.0' });
const [schemaClientTransport, schemaServerTransport] = InMemoryTransport.createLinkedPair();
await schemaServer.connect(schemaServerTransport);
await schemaClient.connect(schemaClientTransport);
const schemaTools = (await schemaClient.listTools()).tools;
await schemaClient.close();
await schemaServer.close();
const sendTool = schemaTools.find((tool) => tool.name === 't3_thread_send');
assert.deepEqual(sendTool?.inputSchema?.properties?.delivery?.enum, ['follow', 'queue', 'steer', 'restart'], 't3_thread_send 应暴露 delivery 枚举');
assert.ok(!sendTool.inputSchema.required?.includes('delivery'), 'delivery 必须为可选参数');
const restartTool = schemaTools.find((tool) => tool.name === 'restart_local_app');
assert.deepEqual(
  restartTool?.inputSchema?.properties?.app?.enum,
  ['t3-usage-tray', 'local-dev-mcp', 't3-gemini-bridge-extension', 'reload-extension'],
  'restart_local_app 应暴露包含扩展热重载目标与别名的白名单枚举'
);

const expectedLocalT3 = ['t3_reply_web'];
const cloudT3Tools = [
  't3_handoff_start',
  't3_thread_mark_done',
  't3_thread_list',
  't3_thread_rename',
  't3_thread_send',
  't3_thread_show'
];
const cloudOrcaTools = [
  'orca_status',
  'orca_handoff_start',
  'orca_session_list',
  'orca_session_show',
  'orca_session_send'
];

assert.deepEqual(localTools, expectedLocalT3, '/local/mcp 只暴露 T3 agent 回推工具 t3_reply_web');
for (const name of cloudT3Tools) {
  assert.ok(publicTools.includes(name), `云端网页端仍应通过 /mcp 使用 ${name}`);
  assert.ok(!localTools.includes(name), `公网编排工具 ${name} 不应出现在 /local/mcp`);
}
for (const name of cloudOrcaTools) {
  assert.ok(publicTools.includes(name), `云端网页端应通过 /mcp 使用 ${name}`);
  assert.ok(!localTools.includes(name), `公网 Orca 编排工具 ${name} 不应出现在 /local/mcp`);
}
assert.ok(publicTools.includes('read_file') && publicTools.includes('magpie_call_tool'), '公共端点仍保留开发与 Magpie 代理工具');
assert.ok(publicTools.includes('send_reminder_email'), '公共端点暴露 send_reminder_email 工具');
assert.ok(publicTools.includes('restart_local_app'), '公共端点暴露白名单重启工具 restart_local_app');
assert.ok(publicTools.includes('gemini_task_report'), '公共端点暴露反向派单结单工具 gemini_task_report');
assert.ok(!localTools.includes('send_reminder_email'), 'send_reminder_email 不应出现在 /local/mcp');
assert.ok(!localTools.includes('restart_local_app'), 'restart_local_app 不应出现在 /local/mcp');
assert.ok(!localTools.includes('gemini_task_report'), 'gemini_task_report 不应出现在 /local/mcp');
assert.ok(!publicTools.includes('t3_reply_web'), 't3_reply_web 仅给本机 AI 使用，不应暴露在公网 /mcp');
assert.ok(!publicTools.some((name) => /delete|archive/i.test(name)), '不得暴露任何 delete / archive 工具');
assert.equal(publicTools.length, 33, '公共端点保留云端 Gemini 使用的 33 个工具（含 6 个 t3_*、5 个 orca_*、restart_local_app 与 gemini_task_report）');
assert.equal(localTools.length, 1, '本机端点仅暴露一个回推工具');

// 回归：拆分入口后 t3_thread_list / t3_handoff_start 的闭包仍须拿到 allowedRoots，
// 否则调用时会抛 ReferenceError: allowedRoots is not defined。
async function callTool(register, name, args, cfg = config) {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  register(server, cfg);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

// 用临时假 t3 可执行文件走通到 CLI 调用层：若 allowedRoots 未定义，会在调用 t3 之前就 ReferenceError。
const fakeT3Dir = path.join(tempRoot, 'fake-t3');
fs.mkdirSync(fakeT3Dir, { recursive: true });
const fakeT3Exe = process.execPath;
const fakeT3Entry = path.join(fakeT3Dir, 'fake-t3-entry.cjs');
fs.writeFileSync(fakeT3Entry, 'process.stdout.write("[]\\n");\n', 'utf8');
const fakeConfig = {
  ...config,
  t3ExePath: fakeT3Exe,
  t3EntryScript: fakeT3Entry,
  t3Home: path.join(tempRoot, 't3home')
};

const t3ListResult = await callTool(registerDevTools, 't3_thread_list', { projectPath: tempRoot }, fakeConfig);
const t3ListText = (t3ListResult.content || []).map((c) => c.text || '').join('\n');
assert.ok(
  !t3ListText.includes('allowedRoots is not defined'),
  `t3_thread_list 不得因闭包变量缺失报错：${t3ListText}`
);
assert.ok(
  !t3ListResult.isError,
  `t3_thread_list 应正常返回线程列表，实际：${t3ListText}`
);

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log('local mcp endpoint tests passed: /local/mcp exposes only t3_reply_web, public endpoint exposes 33 cloud Gemini tools');
