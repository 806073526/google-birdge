import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BASE_DIR, DATA_DIR, LOGS_DIR } from '../src/config.js';
import {
  isSensitivePath,
  isWriteProtectedPath,
  isProtectedPath,
  validatePath,
  validateCommand
} from '../src/guardrails.js';
import { restartLocalApp } from '../src/local-app-restart.js';
import { registerDevTools } from '../src/tools.js';

const repoRoot = path.resolve(BASE_DIR, '..');
const extDir = path.join(repoRoot, 't3-gemini-bridge-extension');
const docsDir = path.join(repoRoot, 'docs');
const srcDir = path.join(BASE_DIR, 'src');
const frpcToml = path.join(repoRoot, 'frpc', 'frpc.toml');

const allowedRoots = [repoRoot];

// 1) Sensitive configs & runtime files MUST be blocked for BOTH read and write
const strictlyBlockedPaths = [
  path.join(DATA_DIR, 'config.json'),
  path.join(DATA_DIR, 'oauth-store.json'),
  path.join(DATA_DIR, 't3-events.json'),
  path.join(DATA_DIR, 'orca-events.json'),
  DATA_DIR,
  path.join(LOGS_DIR, 'server.log'),
  path.join(srcDir, 'config.js'),
  frpcToml,
  path.join(extDir, '.env'),
  path.join(extDir, '.env.production'),
  path.join(docsDir, 'private.key'),
  path.join(docsDir, 'server.pem'),
  path.join(extDir, 'auth-state.json'),
  path.join(extDir, 'orca-runtime.json')
];

for (const sensitivePath of strictlyBlockedPaths) {
  assert.equal(isSensitivePath(sensitivePath), true, `应识别为严格敏感路径: ${sensitivePath}`);
  assert.equal(isProtectedPath(sensitivePath, { access: 'read' }), true, `读取敏感路径应被拦截: ${sensitivePath}`);
  assert.equal(isProtectedPath(sensitivePath, { access: 'write' }), true, `写入敏感路径应被拦截: ${sensitivePath}`);
  assert.throws(
    () => validatePath(sensitivePath, allowedRoots, { access: 'read' }),
    /Access denied/,
    `validatePath(read) 必须拦截敏感路径: ${sensitivePath}`
  );
  assert.throws(
    () => validatePath(sensitivePath, allowedRoots, { access: 'write' }),
    /Access denied/,
    `validatePath(write) 必须拦截敏感路径: ${sensitivePath}`
  );
}

// .env.example template remains allowed
assert.equal(isSensitivePath(path.join(extDir, '.env.example')), false);

// 2) t3-gemini-bridge-extension & docs MUST be allowed for BOTH read and write
const rwAllowedPaths = [
  path.join(extDir, 'content.js'),
  path.join(extDir, 'background.js'),
  path.join(docsDir, 'notes.md')
];
for (const rwPath of rwAllowedPaths) {
  assert.equal(isProtectedPath(rwPath, { access: 'read' }), false, `应放行读取: ${rwPath}`);
  assert.equal(isProtectedPath(rwPath, { access: 'write' }), false, `应放行写入: ${rwPath}`);
  const readRes = validatePath(rwPath, allowedRoots, { access: 'read' });
  const writeRes = validatePath(rwPath, allowedRoots, { access: 'write' });
  assert.ok(readRes.resolved && writeRes.resolved);
}

// 3) local-dev-mcp/src MUST allow read, strictly deny write & command execution
const srcServerPath = path.join(srcDir, 'server.js');
const srcGuardrailsPath = path.join(srcDir, 'guardrails.js');
assert.equal(isSensitivePath(srcServerPath), false);
assert.equal(isWriteProtectedPath(srcServerPath), true);
assert.equal(isProtectedPath(srcServerPath, { access: 'read' }), false, 'local-dev-mcp/src 应允许只读');
assert.equal(isProtectedPath(srcServerPath, { access: 'write' }), true, 'local-dev-mcp/src 必须禁止写入');

const readSrc = validatePath(srcServerPath, allowedRoots, { access: 'read' });
assert.equal(readSrc.resolved, fs.realpathSync.native(srcServerPath));
assert.throws(
  () => validatePath(srcGuardrailsPath, allowedRoots, { access: 'write' }),
  /Access denied.*read-only protected/,
  '写入 local-dev-mcp/src 必须被拒绝'
);
assert.throws(
  () => validatePath(srcGuardrailsPath, allowedRoots),
  /Access denied.*read-only protected/,
  '默认 validatePath (write) 必须拒绝 local-dev-mcp/src'
);
assert.throws(
  () => validateCommand('node -v', srcDir, allowedRoots),
  /Access denied/,
  '不得以 local-dev-mcp/src 作为命令工作目录'
);
assert.throws(
  () => validateCommand('type secret.key', extDir, allowedRoots),
  /Command blocked/,
  '命令中引用 *.key 文件应被拦截'
);
// Command inside t3-gemini-bridge-extension is allowed
const safeExtCwd = validateCommand('node -v', extDir, allowedRoots);
assert.equal(safeExtCwd, fs.realpathSync.native(extDir));

// 4) End-to-end MCP tool tests for read_file / write_file / list_directory / restart_local_app
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-local-app-test-'));
const fakeTrayDir = path.join(tempRoot, 't3-usage-tray');
const fakeDistDir = path.join(fakeTrayDir, 'dist');
fs.mkdirSync(fakeDistDir, { recursive: true });
const fakeExe = path.join(fakeDistDir, 't3-usage-tray.exe');
const fakeNewExe = path.join(fakeDistDir, 't3-usage-tray-new.exe');
fs.writeFileSync(fakeExe, 'OLD-EXE-BINARY', 'utf8');
fs.writeFileSync(fakeNewExe, 'NEW-EXE-BINARY-V2', 'utf8');

const execCalls = [];
const spawnCalls = [];
const reloadCalls = [];
const fakeLocalEventToken = 'test-secret-local-event-token-never-expose';

const testConfig = {
  allowedRoots: [repoRoot],
  maxOutputBytes: 65536,
  magpieSkillsDir: path.join(tempRoot, 'skills'),
  magpieAllowedPrefixes: [],
  t3UsageTrayDir: fakeTrayDir,
  localDevMcpTaskName: '\\SelfWork local-dev-mcp',
  localEventToken: fakeLocalEventToken,
  currentPid: 42424,
  restartExecFile: async (file, args) => {
    execCalls.push({ file, args });
    return { code: 0, stdout: 'SUCCESS', stderr: '' };
  },
  restartSpawnDetached: (file, args, opts) => {
    spawnCalls.push({ file, args, cwd: opts?.cwd });
    return { pid: 55555 };
  },
  reloadExtension: (opts) => {
    reloadCalls.push(opts);
    return {
      ok: true,
      event: 'extension-reload',
      requestedAt: '2026-12-27T04:40:00.000Z',
      clients: 2,
      sseClients: 2
    };
  }
};

const server = new McpServer({ name: 'test-guardrails', version: '1.0.0' });
registerDevTools(server, testConfig);
const client = new Client({ name: 'test-client', version: '1.0.0' });
const [ct, st] = InMemoryTransport.createLinkedPair();
await server.connect(st);
await client.connect(ct);

try {
  // read_file on local-dev-mcp/src/guardrails.js succeeds
  const readOk = await client.callTool({
    name: 'read_file',
    arguments: { path: srcGuardrailsPath, startLine: 1, endLine: 5 }
  });
  assert.equal(Boolean(readOk.isError), false, 'read_file 读取 local-dev-mcp/src 应放行');

  // read_file on local-dev-mcp/data/config.json denied
  const readSecret = await client.callTool({
    name: 'read_file',
    arguments: { path: path.join(DATA_DIR, 'config.json') }
  });
  assert.equal(Boolean(readSecret.isError), true, 'read_file 读取 data/config.json 必须拒绝');
  assert.match(readSecret.content[0].text, /Access denied/);

  // write_file on local-dev-mcp/src/evil.js denied
  const writeSrc = await client.callTool({
    name: 'write_file',
    arguments: { path: path.join(srcDir, 'evil.js'), content: '// bad' }
  });
  assert.equal(Boolean(writeSrc.isError), true, 'write_file 写入 local-dev-mcp/src 必须拒绝');
  assert.match(writeSrc.content[0].text, /Access denied/);

  // list_directory on local-dev-mcp/src hides config.js
  const listSrc = await client.callTool({
    name: 'list_directory',
    arguments: { path: srcDir, depth: 1 }
  });
  assert.equal(Boolean(listSrc.isError), false, 'list_directory 查看 local-dev-mcp/src 应放行');
  assert.match(listSrc.content[0].text, /guardrails\.js/);
  assert.doesNotMatch(listSrc.content[0].text, /\[FILE\] config\.js\b/, 'list_directory 不得暴露 src/config.js');

  // 5) restart_local_app rejects illegal targets & extra params
  await assert.rejects(
    () => restartLocalApp({ app: 'cmd.exe' }, testConfig),
    /Access denied.*whitelist/
  );
  await assert.rejects(
    () => restartLocalApp({ app: '..\\..\\Windows\\System32\\calc.exe' }, testConfig),
    /Access denied.*whitelist/
  );
  await assert.rejects(
    () => restartLocalApp({ app: 't3-usage-tray', command: 'whoami' }, testConfig),
    /Access denied.*unexpected parameter/
  );
  await assert.rejects(
    () => restartLocalApp({ app: 'local-dev-mcp', replaceFromNew: true }, testConfig),
    /only supported for app="t3-usage-tray"/
  );
  await assert.rejects(
    () => restartLocalApp({ app: 't3-gemini-bridge-extension', replaceFromNew: true }, testConfig),
    /only supported for app="t3-usage-tray"/
  );
  await assert.rejects(
    () => restartLocalApp({ app: 'reload-extension', replaceFromNew: true }, testConfig),
    /only supported for app="t3-usage-tray"/
  );
  await assert.rejects(
    () => restartLocalApp({ app: 't3-gemini-bridge-extension' }, {}),
    /Extension reload handler is not attached/
  );
  // MCP schema also rejects illegal app values
  const illegalMcpRes = await client.callTool({
    name: 'restart_local_app',
    arguments: { app: 'notepad.exe' }
  }).catch((err) => ({ isError: true, content: [{ text: String(err?.message || err) }] }));
  assert.equal(Boolean(illegalMcpRes.isError), true, 'MCP 调用非法 restart_local_app 目标必须报错');

  // 6) restart_local_app for t3-usage-tray with replaceFromNew=true replaces exe and launches detached
  const trayRes = await client.callTool({
    name: 'restart_local_app',
    arguments: { app: 't3-usage-tray', replaceFromNew: true }
  });
  assert.equal(Boolean(trayRes.isError), false, trayRes.content[0].text);
  const trayJson = JSON.parse(trayRes.content[0].text);
  assert.equal(trayJson.ok, true);
  assert.equal(trayJson.app, 't3-usage-tray');
  assert.equal(trayJson.replacedFromNew, true);
  assert.equal(trayJson.pid, 55555);
  assert.equal(fs.readFileSync(fakeExe, 'utf8'), 'NEW-EXE-BINARY-V2', 'dist/t3-usage-tray-new.exe 应覆盖为 dist/t3-usage-tray.exe');
  assert.equal(fs.existsSync(fakeNewExe), false, '覆盖后 -new.exe 应已移走');
  assert.equal(execCalls[0].file, 'taskkill.exe');
  assert.deepEqual(execCalls[0].args, ['/IM', 't3-usage-tray.exe', '/F']);
  assert.equal(spawnCalls[0].file, fs.realpathSync.native(fakeExe));

  // 7) restart_local_app for local-dev-mcp schedules smooth restart via \SelfWork local-dev-mcp
  const mcpRes = await client.callTool({
    name: 'restart_local_app',
    arguments: { app: 'local-dev-mcp' }
  });
  assert.equal(Boolean(mcpRes.isError), false, mcpRes.content[0].text);
  const mcpJson = JSON.parse(mcpRes.content[0].text);
  assert.equal(mcpJson.ok, true);
  assert.equal(mcpJson.app, 'local-dev-mcp');
  assert.equal(mcpJson.scheduled, true);
  assert.equal(mcpJson.taskName, '\\SelfWork local-dev-mcp');
  assert.equal(mcpJson.previousPid, 42424);
  assert.equal(spawnCalls[1].file, 'powershell.exe');
  assert.match(spawnCalls[1].args.join(' '), /SelfWork local-dev-mcp/);
  assert.match(spawnCalls[1].args.join(' '), /42424/);

  // 8) restart_local_app for t3-gemini-bridge-extension and alias reload-extension
  const extReloadRes = await client.callTool({
    name: 'restart_local_app',
    arguments: { app: 't3-gemini-bridge-extension' }
  });
  assert.equal(Boolean(extReloadRes.isError), false, extReloadRes.content[0].text);
  assert.doesNotMatch(extReloadRes.content[0].text, new RegExp(fakeLocalEventToken), '不得暴露 localEventToken');
  const extReloadJson = JSON.parse(extReloadRes.content[0].text);
  assert.equal(extReloadJson.ok, true);
  assert.equal(extReloadJson.app, 't3-gemini-bridge-extension');
  assert.equal(extReloadJson.requestedApp, undefined);
  assert.equal(extReloadJson.event, 'extension-reload');
  assert.equal(extReloadJson.sseClients, 2);
  assert.equal(extReloadJson.delivered, true);
  assert.equal(reloadCalls.length, 1);
  assert.equal(reloadCalls[0].requestedApp, 't3-gemini-bridge-extension');

  const aliasReloadRes = await client.callTool({
    name: 'restart_local_app',
    arguments: { app: 'reload-extension' }
  });
  assert.equal(Boolean(aliasReloadRes.isError), false, aliasReloadRes.content[0].text);
  assert.doesNotMatch(aliasReloadRes.content[0].text, new RegExp(fakeLocalEventToken), '别名热重载不得暴露 localEventToken');
  const aliasReloadJson = JSON.parse(aliasReloadRes.content[0].text);
  assert.equal(aliasReloadJson.ok, true);
  assert.equal(aliasReloadJson.app, 't3-gemini-bridge-extension');
  assert.equal(aliasReloadJson.requestedApp, 'reload-extension');
  assert.equal(aliasReloadJson.event, 'extension-reload');
  assert.equal(aliasReloadJson.sseClients, 2);
  assert.equal(aliasReloadJson.delivered, true);
  assert.equal(reloadCalls.length, 2);
  assert.equal(reloadCalls[1].requestedApp, 'reload-extension');

  console.log('guardrails & restart_local_app tests passed: sensitive files blocked, extension/docs rw allowed, local-dev-mcp/src read-only enforced, restart_local_app whitelist verified');
} finally {
  await client.close();
  await server.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
