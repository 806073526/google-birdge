import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools } from '../src/tools.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-t3-oauth-'));

const fakeCliToken = 'fake-cli-session-token-only-in-memory';
const fakePairingCode = 'FULL-ABCDEFGHJKLM';
const fakeOAuthToken = 'fake-oauth-full-access-token-only-in-memory';
const fakeAuthorizationCode = 'fake-authorization-code';
const fakeMcpSessionId = 'fake-mcp-session';
const expectedCliScopes = [
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'source-control:write',
  'access:write'
];

// --- Fake T3 CLI -----------------------------------------------------------
// Mimics `t3 auth session issue ... --json` and `t3 auth session revoke <id>`.
const cliLog = path.join(tempRoot, 'cli-calls.jsonl');
fs.writeFileSync(cliLog, '', 'utf8');
const fakeT3Dir = path.join(tempRoot, 'fake-t3');
fs.mkdirSync(fakeT3Dir, { recursive: true });
const fakeT3Exe = process.execPath;
const fakeT3Entry = path.join(fakeT3Dir, 'fake-t3-entry.cjs');
fs.writeFileSync(
  fakeT3Entry,
  `
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'auth' && args[1] === 'session' && args[2] === 'issue') {
  process.stdout.write(JSON.stringify({
    sessionId: 'fake-session-1',
    token: ${JSON.stringify(fakeCliToken)},
    subject: 'cli-issued-session'
  }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'session' && args[2] === 'revoke' && args[3] === '--session-id' && args.length === 5) {
  process.stdout.write('Revoked ' + args[4] + '\\n');
  process.exit(0);
}
process.stderr.write('unexpected fake t3 cli args');
process.exit(1);
`,
  'utf8'
);

// --- Mock official T3 auth / OAuth / MCP endpoints -------------------------
const state = {
  threads: {
    'mcp:thread-1': {
      threadId: 'mcp:thread-1',
      projectId: 'project:1',
      title: 'Original Title',
      settled: false,
      settledAt: null,
      archived: false,
      status: 'completed',
      runtimeMode: 'full-access',
      interactionMode: 'default'
    }
  },
  calls: [],
  revokedOAuthTokens: [],
  revokedPairingLinks: [],
  failDecision: false,
  failTool: null
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  const chunks = [];
  return new Promise((resolve) => {
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const rawBody = await readBody(req);
  let body = {};
  if (rawBody) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = {};
    }
  }

  if (url.pathname === '/api/auth/pairing-token' && req.method === 'POST') {
    assert.equal(req.headers.authorization, `Bearer ${fakeCliToken}`);
    assert.equal(body.access, 'full-access');
    json(res, 200, {
      id: 'pair-1',
      credential: fakePairingCode,
      label: body.label,
      expiresAt: '2026-12-17T01:00:00.000Z',
      access: 'full-access'
    });
    return;
  }

  if (url.pathname === '/api/auth/pairing-links/revoke' && req.method === 'POST') {
    assert.equal(req.headers.authorization, `Bearer ${fakeCliToken}`);
    state.revokedPairingLinks.push(body.id);
    json(res, 200, { revoked: true });
    return;
  }

  if (url.pathname === '/oauth/mcp/register' && req.method === 'POST') {
    assert.deepEqual(body.redirect_uris, ['http://127.0.0.1/t3-code-local-mcp-oauth']);
    json(res, 201, {
      client_id: 'mock-client-id',
      client_name: body.client_name,
      redirect_uris: body.redirect_uris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    });
    return;
  }

  if (url.pathname === '/oauth/mcp/authorize' && req.method === 'GET') {
    const q = url.searchParams;
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('client_id'), 'mock-client-id');
    assert.equal(q.get('redirect_uri'), 'http://127.0.0.1/t3-code-local-mcp-oauth');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('code_challenge') || '', /^[A-Za-z0-9_-]{43}$/);
    assert.equal(q.get('resource'), `${mockOrigin}/mcp`);
    assert.ok(q.get('state'));
    res.writeHead(302, { location: '/connect-agent?client_id=mock-client-id' });
    res.end();
    return;
  }

  if (url.pathname === '/oauth/mcp/decision' && req.method === 'POST') {
    assert.equal(body.authorization.response_type, 'code');
    assert.equal(body.decision?._tag, 'pairing-code');
    assert.equal(body.decision?.access, 'full-access');
    if (state.failDecision) {
      json(res, 400, { error: 'access_denied', error_description: 'mock decision failure' });
      return;
    }
    assert.equal(body.decision?.code, fakePairingCode);
    const auth = body.authorization;
    json(res, 200, {
      redirectTo: `http://127.0.0.1/t3-code-local-mcp-oauth?code=${fakeAuthorizationCode}&state=${encodeURIComponent(auth.state)}&iss=${encodeURIComponent(mockOrigin)}`
    });
    return;
  }

  if (url.pathname === '/oauth/mcp/token' && req.method === 'POST') {
    const form = new URLSearchParams(rawBody);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), fakeAuthorizationCode);
    assert.equal(form.get('redirect_uri'), 'http://127.0.0.1/t3-code-local-mcp-oauth');
    assert.equal(form.get('client_id'), 'mock-client-id');
    assert.equal(form.get('resource'), `${mockOrigin}/mcp`);
    const verifier = form.get('code_verifier') || '';
    assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
    const lastChallenge = state.lastCodeChallenge;
    const actualChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    assert.equal(actualChallenge, lastChallenge, 'PKCE verifier must match authorize challenge');
    json(res, 200, {
      access_token: fakeOAuthToken,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'orchestration:read orchestration:operate settings:write source-control:write'
    });
    return;
  }

  if (url.pathname === '/oauth/mcp/revoke' && req.method === 'POST') {
    const form = new URLSearchParams(rawBody);
    state.revokedOAuthTokens.push(form.get('token'));
    res.writeHead(200);
    res.end();
    return;
  }

  if (url.pathname === '/mcp' && req.method === 'POST') {
    assert.equal(req.headers.authorization, `Bearer ${fakeOAuthToken}`);
    assert.match(req.headers.accept || '', /application\/json/);
    assert.match(req.headers.accept || '', /text\/event-stream/);
    if (body.method === 'initialize') {
      json(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            serverInfo: { name: 'mock', version: '1' }
          }
        },
        { 'mcp-session-id': fakeMcpSessionId }
      );
      return;
    }
    assert.equal(req.headers['mcp-session-id'], fakeMcpSessionId);
    assert.equal(req.headers['mcp-protocol-version'], '2025-06-18');
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments || {};
      state.calls.push({ name, args });
      if (state.failTool === name) {
        json(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ message: 'injected tool failure' }) }]
          }
        });
        return;
      }
      if (name === 't3_thread_read') {
        const thread = state.threads[args.threadId];
        if (!thread) {
          json(res, 200, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ message: `Thread ${args.threadId} not found` }) }]
            }
          });
          return;
        }
        json(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ thread, messages: [] }) }]
          }
        });
        return;
      }
      if (name === 't3_thread_send') {
        const thread = state.threads[args.threadId];
        if (!thread) {
          json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'thread_not_found' } });
          return;
        }
        const resultDelivery = args.mode === 'queue' ? 'queued' : args.mode === 'steer' ? 'steered' : args.mode === 'restart' ? 'restarted' : 'started';
        json(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({
              threadId: thread.threadId,
              messageId: 'msg-send-1',
              runId: 'run-send-1',
              status: 'running',
              delivery: resultDelivery
            }) }]
          }
        });
        return;
      }
      if (name === 't3_thread_update') {
        assert.equal(args.action, 'rename');
        assert.equal(typeof args.title, 'string');
        const thread = state.threads[args.threadId];
        if (!thread) {
          json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'thread_not_found' } });
          return;
        }
        thread.title = args.title;
        json(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ threadId: thread.threadId, title: thread.title, commandId: 'cmd-rename-1', sequence: 11 }) }]
          }
        });
        return;
      }
      if (name === 't3_thread_organize') {
        assert.ok(['settle', 'unsettle'].includes(args.action), 'only settle/unsettle are allowed in tests');
        const thread = state.threads[args.threadId];
        if (!thread) {
          json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'thread_not_found' } });
          return;
        }
        if (args.action === 'settle') {
          thread.settled = true;
          thread.settledAt = '2026-12-17T00:00:00.000Z';
        } else {
          thread.settled = false;
          thread.settledAt = null;
        }
        json(res, 200, {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ sequence: 12 }) }]
          }
        });
        return;
      }
      json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: `Tool '${name}' not found` } });
      return;
    }
    json(res, 400, { error: 'bad request' });
    return;
  }

  json(res, 404, { error: 'not_found' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const mockOrigin = `http://127.0.0.1:${server.address().port}`;

// Capture the PKCE challenge issued by the client so `/oauth/mcp/token` can
// verify the verifier corresponds to it.
const originalAuthorizeHandler = server.listeners('request')[0];
server.removeAllListeners('request');
server.on('request', (req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/oauth/mcp/authorize')) {
    const url = new URL(req.url, mockOrigin);
    state.lastCodeChallenge = url.searchParams.get('code_challenge');
  }
  originalAuthorizeHandler(req, res);
});

const config = {
  allowedRoots: [tempRoot],
  maxOutputBytes: 65536,
  magpieSkillsDir: path.join(tempRoot, 'skills'),
  magpieAllowedPrefixes: [],
  t3McpRunsFile: path.join(tempRoot, 't3-mcp-runs.json'),
  t3ExePath: fakeT3Exe,
  t3EntryScript: fakeT3Entry,
  t3Home: path.join(tempRoot, 't3home'),
  t3ServerOrigin: mockOrigin
};

async function callTool(name, args) {
  const mcp = new McpServer({ name: 'test', version: '1.0.0' });
  registerDevTools(mcp, config);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await mcp.close();
  }
}

function textOf(result) {
  return (result.content || []).map((c) => c.text || '').join('\n');
}

function readCliCalls() {
  return fs.readFileSync(cliLog, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function assertNoSecretLeak(text) {
  for (const secret of [fakeOAuthToken, fakeCliToken, fakePairingCode]) {
    assert.ok(!text.includes(secret), `result must not expose secret ${secret}`);
  }
}

try {
  // 1) Rename succeeds through the full one-time OAuth flow with FULL access.
  state.calls.length = 0;
  const renameResult = await callTool('t3_thread_rename', {
    threadId: 'mcp:thread-1',
    title: '  任意新标题 (no prefix enforced)  '
  });
  const renameText = textOf(renameResult);
  assert.ok(!renameResult.isError, `rename should succeed: ${renameText}`);
  assert.equal(state.threads['mcp:thread-1'].title, '任意新标题 (no prefix enforced)');
  assert.match(renameText, /previousTitle: Original Title/);
  assert.match(renameText, /newTitle: 任意新标题 \(no prefix enforced\)/);
  assert.match(renameText, /runtimeMode: full-access/);
  const expectedOrder = ['t3_thread_read', 't3_thread_update', 't3_thread_read'];
  assert.deepEqual(state.calls.map((c) => c.name), expectedOrder);
  assert.equal(state.calls[1].args.action, 'rename');
  assertNoSecretLeak(renameText);

  // The CLI session was issued with the minimal FULL-access delegation scopes
  // and revoked by its positional session id.
  const cliAfterRename = readCliCalls();
  const issueCall = cliAfterRename.find((args) => args[0] === 'auth' && args[2] === 'issue');
  assert.ok(issueCall, 'auth session issue must be called');
  for (const scope of expectedCliScopes) {
    const index = issueCall.indexOf(scope);
    assert.ok(index > 0 && issueCall[index - 1] === '--scope', `missing scope ${scope}`);
  }
  assert.ok(issueCall.includes('--ttl') && issueCall.includes('2m'));
  assert.ok(!issueCall.includes('--subject'), 'temporary CLI session must use the default subject');
  const revokeCall = cliAfterRename.find((args) => args[0] === 'auth' && args[2] === 'revoke');
  assert.ok(revokeCall);
  assert.deepEqual(revokeCall, ['auth', 'session', 'revoke', '--session-id', 'fake-session-1']);

  // OAuth session token and one-time pairing link were revoked.
  assert.deepEqual(state.revokedOAuthTokens, [fakeOAuthToken]);
  assert.deepEqual(state.revokedPairingLinks, ['pair-1']);

  // 2) Blank title is rejected before any CLI/HTTP work.
  const cliBeforeBlank = readCliCalls().length;
  const revokedBeforeBlank = state.revokedOAuthTokens.length;
  const blankResult = await callTool('t3_thread_rename', { threadId: 'mcp:thread-1', title: '   ' });
  assert.ok(blankResult.isError, 'blank title must be rejected');
  assert.match(textOf(blankResult), /non-empty/);
  assert.equal(readCliCalls().length, cliBeforeBlank, 'blank title must not invoke T3 CLI');
  assert.equal(state.revokedOAuthTokens.length, revokedBeforeBlank);

  // 3) Mark done maps to t3_thread_organize settle and is idempotent.
  state.calls.length = 0;
  const doneResult = await callTool('t3_thread_mark_done', { threadId: 'mcp:thread-1' });
  const doneText = textOf(doneResult);
  assert.ok(!doneResult.isError, `mark_done should succeed: ${doneText}`);
  assert.equal(state.threads['mcp:thread-1'].settled, true);
  assert.match(doneText, /previousSettled: false/);
  assert.match(doneText, /settled: true/);
  assert.match(doneText, /after: .*settled: true/);
  assert.ok(state.calls.some((c) => c.name === 't3_thread_organize' && c.args.action === 'settle'));
  assert.ok(!state.calls.some((c) => c.name === 't3_thread_organize' && ['archive', 'unarchive'].includes(c.args.action)));
  assertNoSecretLeak(doneText);

  const doneAgain = await callTool('t3_thread_mark_done', { threadId: 'mcp:thread-1' });
  assert.ok(!doneAgain.isError, `repeat mark_done should succeed: ${textOf(doneAgain)}`);
  assert.match(textOf(doneAgain), /previousSettled: true/);

  // 4) Unknown thread fails and still revokes OAuth token, pairing link, CLI session.
  state.revokedOAuthTokens.length = 0;
  state.revokedPairingLinks.length = 0;
  const cliBeforeMissing = readCliCalls().length;
  const missing = await callTool('t3_thread_mark_done', { threadId: 'mcp:missing' });
  assert.ok(missing.isError, 'unknown thread should fail');
  assert.match(textOf(missing), /not found/i);
  assert.deepEqual(state.revokedOAuthTokens, [fakeOAuthToken]);
  assert.deepEqual(state.revokedPairingLinks, ['pair-1']);
  assert.ok(readCliCalls().slice(cliBeforeMissing).some((args) => args[2] === 'revoke' && args[4] === 'fake-session-1'));
  assertNoSecretLeak(textOf(missing));

  // 5) Tool failure after token issuance still revokes every credential.
  state.failTool = 't3_thread_update';
  state.revokedOAuthTokens.length = 0;
  state.revokedPairingLinks.length = 0;
  const cliBeforeFailTool = readCliCalls().length;
  const failedTool = await callTool('t3_thread_rename', { threadId: 'mcp:thread-1', title: 'will fail' });
  assert.ok(failedTool.isError, 'injected tool failure should surface as error');
  assert.match(textOf(failedTool), /injected tool failure/);
  assert.deepEqual(state.revokedOAuthTokens, [fakeOAuthToken]);
  assert.deepEqual(state.revokedPairingLinks, ['pair-1']);
  assert.ok(readCliCalls().slice(cliBeforeFailTool).some((args) => args[2] === 'revoke' && args[4] === 'fake-session-1'));
  assertNoSecretLeak(textOf(failedTool));
  state.failTool = null;

  // 6) Failure before token exchange (decision rejected) still revokes the
  // temporary CLI session and the unused pairing link; no OAuth token exists.
  state.failDecision = true;
  state.revokedOAuthTokens.length = 0;
  state.revokedPairingLinks.length = 0;
  const cliBeforeDecisionFail = readCliCalls().length;
  const failedDecision = await callTool('t3_thread_rename', { threadId: 'mcp:thread-1', title: 'decision fail' });
  assert.ok(failedDecision.isError, 'decision failure should surface as error');
  assert.match(textOf(failedDecision), /mock decision failure/);
  assert.deepEqual(state.revokedOAuthTokens, [], 'no OAuth token was issued');
  assert.deepEqual(state.revokedPairingLinks, ['pair-1']);
  assert.ok(readCliCalls().slice(cliBeforeDecisionFail).some((args) => args[2] === 'revoke' && args[4] === 'fake-session-1'));
  assertNoSecretLeak(textOf(failedDecision));
  state.failDecision = false;

  // 7) t3_thread_send uses the official MCP tool and maps follow to the local T3 followUpBehavior.
  const settingsPath = path.join(config.t3Home, 'userdata', 'client-settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ followUpBehavior: 'steer' }), 'utf8');

  state.calls.length = 0;
  const followSteer = await callTool('t3_thread_send', {
    threadId: 'mcp:thread-1',
    message: '请停止当前操作'
  });
  const followSteerText = textOf(followSteer);
  assert.ok(!followSteer.isError, `follow send should succeed: ${followSteerText}`);
  assert.equal(state.calls[0].name, 't3_thread_send');
  assert.equal(state.calls[0].args.mode, 'auto');
  assert.equal(state.calls[0].args.message, '请停止当前操作');
  assert.match(followSteerText, /requestedDelivery: follow/);
  assert.match(followSteerText, /mode: auto/);
  assert.match(followSteerText, /resultDelivery: started/);
  assert.match(followSteerText, /"runId": "run-send-1"/);
  assertNoSecretLeak(followSteerText);

  fs.writeFileSync(settingsPath, JSON.stringify({ followUpBehavior: 'queue' }), 'utf8');
  state.calls.length = 0;
  const followQueue = await callTool('t3_thread_send', {
    threadId: 'mcp:thread-1',
    message: '排队',
    delivery: 'follow'
  });
  assert.ok(!followQueue.isError, `follow queue send should succeed: ${textOf(followQueue)}`);
  assert.equal(state.calls[0].args.mode, 'queue');
  assert.match(textOf(followQueue), /resultDelivery: queued/);

  for (const [delivery, expectedMode, expectedResult] of [
    ['queue', 'queue', 'queued'],
    ['steer', 'steer', 'steered'],
    ['restart', 'restart', 'restarted']
  ]) {
    state.calls.length = 0;
    const sent = await callTool('t3_thread_send', {
      threadId: 'mcp:thread-1',
      message: `delivery-${delivery}`,
      delivery
    });
    assert.ok(!sent.isError, `${delivery} send should succeed: ${textOf(sent)}`);
    assert.equal(state.calls[0].name, 't3_thread_send');
    assert.equal(state.calls[0].args.mode, expectedMode);
    assert.equal(state.calls[0].args.message, `delivery-${delivery}`);
    assert.match(textOf(sent), new RegExp(`requestedDelivery: ${delivery}`));
    assert.match(textOf(sent), new RegExp(`mode: ${expectedMode}`));
    assert.match(textOf(sent), new RegExp(`resultDelivery: ${expectedResult}`));
    assertNoSecretLeak(textOf(sent));
  }
  assert.ok(!readCliCalls().some((args) => args[0] === 'thread' && args[1] === 'send'), 't3_thread_send must not invoke CLI thread send');

  state.revokedOAuthTokens.length = 0;
  state.revokedPairingLinks.length = 0;
  state.calls.length = 0;
  const missingSend = await callTool('t3_thread_send', {
    threadId: 'mcp:missing',
    message: 'should fail',
    delivery: 'restart'
  });
  assert.ok(missingSend.isError, 'unknown thread send should fail');
  assert.match(textOf(missingSend), /thread_not_found/i);
  assert.deepEqual(state.revokedOAuthTokens, [fakeOAuthToken]);
  assert.deepEqual(state.revokedPairingLinks, ['pair-1']);
  assertNoSecretLeak(textOf(missingSend));

  // 8) No secret was written into the fake CLI log (only argument arrays);
  // the production CLI stderr path never includes stdout.
  const cliLogText = fs.readFileSync(cliLog, 'utf8');
  assert.ok(!cliLogText.includes(fakeOAuthToken));
  assert.ok(!cliLogText.includes(fakePairingCode));
  assert.ok(!cliLogText.includes(fakeCliToken), 'the issued CLI token must not be logged');

  // 9) Public tool registration exposes only rename/mark_done management tools,
  // with no delete/archive tools.
  const namesServer = new McpServer({ name: 'test2', version: '1.0.0' });
  registerDevTools(namesServer, config);
  const listClient = new Client({ name: 'test-client2', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await namesServer.connect(st);
  await listClient.connect(ct);
  const tools = (await listClient.listTools()).tools;
  await listClient.close();
  await namesServer.close();
  const toolNames = tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('t3_thread_rename'));
  assert.ok(toolNames.includes('t3_thread_mark_done'));
  assert.ok(!toolNames.some((name) => /delete|archive/i.test(name)), 'no delete/archive tools exposed');
  const renameSchema = tools.find((tool) => tool.name === 't3_thread_rename').inputSchema;
  const doneSchema = tools.find((tool) => tool.name === 't3_thread_mark_done').inputSchema;
  assert.deepEqual(renameSchema.required.sort(), ['threadId', 'title']);
  assert.deepEqual(doneSchema.required, ['threadId']);

  console.log('t3 thread management tests passed: OAuth full-access register/authorize/decision/token, rename, settle, send delivery modes, idempotency, cleanup on failure, no secret leaks, no delete/archive tools');
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
