import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerDevTools } from '../src/tools.js';
import { sendMail, redactSmtpSecrets, isValidEmailAddress } from '../src/mailer.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-mcp-reminder-email-'));

async function withMcpClient(config, fn) {
  const server = new McpServer({ name: 'test-reminder-email', version: '1.0.0' });
  registerDevTools(server, config);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

try {
  // 1. Direct helper checks (redaction + email validation + missing SMTP credentials)
  const fakeAuthCode = 'qq_auth_secret_9876543210';
  const fakeAuthBase64 = Buffer.from(fakeAuthCode, 'utf8').toString('base64');
  assert.equal(
    redactSmtpSecrets(`AUTH failed for ${fakeAuthCode} (b64=${fakeAuthBase64})`, {
      smtp: { password: fakeAuthCode }
    }),
    'AUTH failed for [REDACTED] (b64=[REDACTED])'
  );
  assert.equal(isValidEmailAddress('806073526@qq.com'), true);
  assert.equal(isValidEmailAddress('bad\r\n@qq.com'), false);
  assert.equal(isValidEmailAddress('bad <806073526@qq.com>'), false);
  assert.equal(isValidEmailAddress('not-an-email'), false);

  await assert.rejects(
    () => sendMail({ smtp: { host: 'smtp.qq.com', user: '2431949231@qq.com', password: '' } }, {
      to: '806073526@qq.com',
      subject: 'Test',
      text: 'Body'
    }),
    /data\/config\.json/
  );

  // 2. Tool schema & mocked SMTP success path (default recipient + trimmed subject)
  const sentCalls = [];
  const baseConfig = {
    allowedRoots: [tempRoot],
    maxOutputBytes: 65536,
    magpieSkillsDir: path.join(tempRoot, 'skills'),
    magpieAllowedPrefixes: [],
    smtp: {
      host: 'smtp.qq.com',
      port: 465,
      secure: true,
      user: '2431949231@qq.com',
      from: '2431949231@qq.com',
      password: fakeAuthCode
    },
    sendMail: async (cfg, payload) => {
      sentCalls.push({ cfg, payload });
      return {
        ok: true,
        host: cfg.smtp.host,
        port: cfg.smtp.port,
        secure: cfg.smtp.secure,
        from: cfg.smtp.from,
        to: payload.to,
        messageId: '<mock-msg-1@qq.com>',
        fallbackFromError: `primary failed with ${fakeAuthCode}`
      };
    }
  };

  await withMcpClient(baseConfig, async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((t) => t.name === 'send_reminder_email');
    assert.ok(tool, 'send_reminder_email must be registered');
    assert.deepEqual(tool.inputSchema.required, ['subject', 'body']);
    assert.equal(tool.inputSchema.properties.subject.maxLength, 200);
    assert.equal(tool.inputSchema.properties.to.format, 'email');

    // Default recipient + subject trim + redaction of fallbackFromError
    const resDefault = await client.callTool({
      name: 'send_reminder_email',
      arguments: {
        subject: '  [提醒] 每日巡检  ',
        body: '第一行\n第二行'
      }
    });
    assert.equal(resDefault.isError, undefined);
    const textDefault = resDefault.content.map((c) => c.text).join('\n');
    assert.match(textDefault, /to: 806073526@qq\.com/);
    assert.match(textDefault, /subject: \[提醒\] 每日巡检/);
    assert.match(textDefault, /messageId: <mock-msg-1@qq\.com>/);
    assert.ok(!textDefault.includes(fakeAuthCode), 'response must never echo SMTP password');
    assert.ok(!textDefault.includes(fakeAuthBase64), 'response must never echo base64 SMTP password');
    assert.match(textDefault, /\[REDACTED\]/);

    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].payload.to, '806073526@qq.com');
    assert.equal(sentCalls[0].payload.subject, '[提醒] 每日巡检');
    assert.equal(sentCalls[0].payload.text, '第一行\n第二行');

    // Custom recipient
    const resCustom = await client.callTool({
      name: 'send_reminder_email',
      arguments: {
        subject: 'Custom Target',
        body: 'Plain body',
        to: '  custom@example.com  '
      }
    });
    assert.equal(resCustom.isError, undefined);
    assert.equal(sentCalls[1].payload.to, 'custom@example.com');

    // Validation rejections
    const blankSubject = await client.callTool({
      name: 'send_reminder_email',
      arguments: { subject: '   ', body: 'hello' }
    });
    assert.equal(blankSubject.isError, true);

    const longSubject = await client.callTool({
      name: 'send_reminder_email',
      arguments: { subject: 'x'.repeat(201), body: 'hello' }
    });
    assert.equal(longSubject.isError, true);

    const blankBody = await client.callTool({
      name: 'send_reminder_email',
      arguments: { subject: 'ok', body: '  \n\t ' }
    });
    assert.equal(blankBody.isError, true);

    const badTo = await client.callTool({
      name: 'send_reminder_email',
      arguments: { subject: 'ok', body: 'hello', to: 'not-an-email' }
    });
    assert.equal(badTo.isError, true);
  });

  // 3. Error redaction when SMTP fails with plaintext + base64 secret in error message
  const failingConfig = {
    ...baseConfig,
    sendMail: async () => {
      throw new Error(`535 Login fail user=2431949231@qq.com pass=${fakeAuthCode} b64=${fakeAuthBase64}`);
    }
  };

  await withMcpClient(failingConfig, async (client) => {
    const errRes = await client.callTool({
      name: 'send_reminder_email',
      arguments: { subject: 'Fail test', body: 'Body' }
    });
    assert.equal(errRes.isError, true);
    const errText = errRes.content.map((c) => c.text).join('\n');
    assert.ok(!errText.includes(fakeAuthCode), 'error response must redact plaintext SMTP password');
    assert.ok(!errText.includes(fakeAuthBase64), 'error response must redact base64 SMTP password');
    assert.match(errText, /\[REDACTED\]/);
  });

  console.log('send-reminder-email tests passed: schema, default recipient, validation, mocked SMTP, and secret redaction');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
