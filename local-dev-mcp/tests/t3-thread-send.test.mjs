import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { resolveSendMode } from '../src/t3-bridge.js';
import { registerDevTools } from '../src/tools.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-send-mode-'));
const t3Home = path.join(tempRoot, 't3home');
const settingsPath = path.join(t3Home, 'userdata', 'client-settings.json');
const config = { t3Home };

try {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  fs.writeFileSync(settingsPath, JSON.stringify({ followUpBehavior: 'steer' }), 'utf8');
  assert.equal(resolveSendMode('follow', config), 'auto');
  assert.equal(resolveSendMode(undefined, config), 'auto');

  fs.writeFileSync(settingsPath, JSON.stringify({ followUpBehavior: 'queue' }), 'utf8');
  assert.equal(resolveSendMode('follow', config), 'queue');
  assert.equal(resolveSendMode(undefined, config), 'queue');

  fs.rmSync(settingsPath);
  assert.equal(resolveSendMode('follow', config), 'auto', 'missing settings must fall back to auto');

  fs.writeFileSync(settingsPath, '{not-json', 'utf8');
  assert.equal(resolveSendMode('follow', config), 'auto', 'malformed settings must fall back to auto');

  fs.writeFileSync(settingsPath, JSON.stringify({ followUpBehavior: 'queue' }), 'utf8');
  assert.equal(resolveSendMode('queue', config), 'queue');
  assert.equal(resolveSendMode('steer', config), 'steer');
  assert.equal(resolveSendMode('restart', config), 'restart');

  const server = new McpServer({ name: 'test', version: '1.0.0' });
  registerDevTools(server, { ...config, allowedRoots: [tempRoot] });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const listed = await client.listTools();
  await client.close();
  await server.close();

  const sendTool = listed.tools.find((tool) => tool.name === 't3_thread_send');
  assert.ok(sendTool, 't3_thread_send must be registered');
  const delivery = sendTool.inputSchema.properties.delivery;
  assert.ok(delivery, 't3_thread_send schema must expose delivery');
  assert.deepEqual(delivery.enum, ['follow', 'queue', 'steer', 'restart']);
  assert.ok(!sendTool.inputSchema.required.includes('delivery'), 'delivery must be optional');
  assert.match(delivery.description, /followUpBehavior/);
  assert.match(delivery.description, /thread_not_sendable/);

  console.log('t3 thread send tests passed: resolveSendMode mappings and delivery schema');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
