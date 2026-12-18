import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getReadOnlyAllowedRoots, isInsideRoot, validatePath, validateCommand } from '../src/guardrails.js';
import { MagpieHubClient } from '../src/magpie-bridge.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-readonly-temp-test-'));
const workspaceRoot = path.join(tempRoot, 'workspace');
const tempBase = path.join(tempRoot, 'temp');
const evolTempDir = path.join(tempBase, 'EvolMergeGuard-MCP');
const attachmentPath = path.join(evolTempDir, 'attachment.png');
const outsidePath = path.join(tempBase, 'outside.txt');
const outsideDir = path.join(tempBase, 'EvolMergeGuard-MCP-evil');
const siblingFile = path.join(outsideDir, 'escape.txt');
const linkPath = path.join(evolTempDir, 'escape-link.txt');

fs.mkdirSync(workspaceRoot, { recursive: true });
fs.mkdirSync(evolTempDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(attachmentPath, 'attachment');
fs.writeFileSync(outsidePath, 'outside');
fs.writeFileSync(siblingFile, 'escape');
let hasSymlink = false;
try {
  fs.symlinkSync(outsidePath, linkPath, 'file');
  hasSymlink = true;
} catch {
  // Windows may require elevated privileges or Developer Mode for symlinks.
}

const originalTmpdir = os.tmpdir;
os.tmpdir = () => tempBase;

try {
  const readOnlyRoots = getReadOnlyAllowedRoots();
  const realTempDir = fs.realpathSync.native(evolTempDir);
  assert.ok(readOnlyRoots.some((root) => path.resolve(root) === path.resolve(evolTempDir)), '应包含 os.tmpdir() 下的 EvolMergeGuard-MCP');
  assert.ok(readOnlyRoots.some((root) => path.resolve(root) === path.resolve(realTempDir)), '应包含 realpathSync.native 规范化后的真实目录');

  const viaLongPath = validatePath(attachmentPath, [workspaceRoot], { readOnly: true });
  assert.equal(viaLongPath.resolved, fs.realpathSync.native(attachmentPath), '只读校验应返回规范化后的真实文件路径');
  assert.equal(viaLongPath.root, realTempDir, '匹配到的根目录应为 EvolMergeGuard-MCP');

  const viaNormalizedInput = validatePath(fs.realpathSync.native(attachmentPath), [workspaceRoot], { readOnly: true });
  assert.equal(viaNormalizedInput.resolved, fs.realpathSync.native(attachmentPath));

  const viaNonNativeRealpath = validatePath(fs.realpathSync(attachmentPath), [workspaceRoot], { readOnly: true });
  assert.equal(viaNonNativeRealpath.resolved, fs.realpathSync.native(attachmentPath));

  assert.throws(
    () => validatePath(attachmentPath, [workspaceRoot]),
    /Access denied/,
    '默认（写/命令）校验不得放行 EvolMergeGuard-MCP'
  );

  assert.throws(
    () => validatePath(path.join(evolTempDir, '..', 'outside.txt'), [workspaceRoot], { readOnly: true }),
    /Access denied/,
    '.. 路径穿越到上级目录应被拦截'
  );
  assert.throws(
    () => validatePath(path.join(evolTempDir, '..', '..', 'outside.txt'), [workspaceRoot], { readOnly: true }),
    /Access denied/,
    '多级 .. 路径穿越应被拦截'
  );
  assert.throws(
    () => validatePath(outsidePath, [workspaceRoot], { readOnly: true }),
    /Access denied/,
    '整个 %TEMP% 目录不得被放行'
  );
  assert.throws(
    () => validatePath(siblingFile, [workspaceRoot], { readOnly: true }),
    /Access denied/,
    '同前缀兄弟目录（EvolMergeGuard-MCP-evil）不得被放行'
  );

  if (hasSymlink) {
    assert.throws(
      () => validatePath(linkPath, [workspaceRoot], { readOnly: true }),
      /Access denied/,
      '指向放行目录外部的符号链接应被拦截'
    );
  }

  assert.throws(
    () => validatePath(path.join(evolTempDir, 'new-file.txt'), [workspaceRoot], { readOnly: true }),
    /Access denied/,
    '不存在的目标即使位于只读目录下也不应被放行'
  );

  const attachmentReadOnly = validatePath(attachmentPath, [workspaceRoot], { readOnly: true, allowProtected: false });
  assert.equal(attachmentReadOnly.resolved, fs.realpathSync.native(attachmentPath), '普通附件不应被误判为受保护路径');
} catch (err) {
  throw err;
}

os.tmpdir = originalTmpdir;
os.tmpdir = () => tempBase;

// Magpie 桥接：只读检查放行，写工具与命令工具保持拒绝
const originalFetch = globalThis.fetch;
const capturedCalls = [];
globalThis.fetch = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  if (body.method === 'initialize') {
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'test-session' }
    });
  }
  if (body.method === 'tools/call') {
    capturedCalls.push(body.params);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
};

try {
  const client = new MagpieHubClient({
    magpieHubUrl: 'http://127.0.0.1:3425/mcp/magpie/hub',
    magpieAllowedPrefixes: ['fastctx__', 'EvolTaskTools__'],
    maxOutputBytes: 65536,
    magpieDbAllowWrite: false
  });

  await client.callAllowedTool('fastctx__inspect_local_file', { file_path: attachmentPath }, [workspaceRoot]);
  assert.equal(capturedCalls.length, 1, 'fastctx__inspect_local_file 应放行 EvolMergeGuard-MCP 文件');
  assert.equal(capturedCalls[0].arguments.file_path, fs.realpathSync.native(attachmentPath), '放行后应传入规范化路径');

  await client.callAllowedTool(
    'fastctx__inspect_local_file',
    { files: [{ path: attachmentPath }, { path: fs.realpathSync.native(attachmentPath) }] },
    [workspaceRoot]
  );
  assert.equal(capturedCalls.length, 2, 'files 批量只读检查应放行');
  assert.deepEqual(
    capturedCalls[1].arguments.files.map((entry) => entry.path),
    [fs.realpathSync.native(attachmentPath), fs.realpathSync.native(attachmentPath)]
  );

  const deniedCalls = [
    ['fastctx__replace', { path: attachmentPath, pattern: 'x', replacement: 'y' }],
    ['fastctx__glob', { path: evolTempDir, pattern: '*.png' }],
    ['fastctx__grep', { path: evolTempDir, pattern: 'attachment' }],
    ['fastctx__inspect_local_file', { file_path: outsidePath }],
    ['fastctx__inspect_local_file', { file_path: path.join(evolTempDir, '..', 'outside.txt') }]
  ];
  for (const [toolName, args] of deniedCalls) {
    const before = capturedCalls.length;
    let denied = false;
    try {
      await client.callAllowedTool(toolName, args, [workspaceRoot]);
    } catch (err) {
      denied = /Access denied/.test(err.message);
    }
    assert.ok(denied, `${toolName} 不应放行该路径/场景`);
    assert.equal(capturedCalls.length, before, `${toolName} 被拦截时不得转发到 Magpie Hub`);
  }

  const beforeAttachmentCall = capturedCalls.length;
  await client.callAllowedTool('EvolTaskTools__read_attachment', { fileId: 1, workItem: 'task:1' }, [workspaceRoot]);
  assert.equal(capturedCalls.length, beforeAttachmentCall + 1, 'EvolTaskTools__read_attachment 仍应正常转发');
  assert.equal(
    isInsideRoot(attachmentPath, workspaceRoot),
    false,
    '附件下载路径不在原工作区白名单内'
  );

  assert.throws(
    () => validateCommand('type x', evolTempDir, [workspaceRoot]),
    /Access denied/,
    '命令执行 cwd 不得使用只读临时目录'
  );
} finally {
  globalThis.fetch = originalFetch;
  os.tmpdir = originalTmpdir;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log('evol merge guard readonly temp tests passed');
