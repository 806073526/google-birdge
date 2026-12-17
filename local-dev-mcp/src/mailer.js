import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';

function encodeHeaderUtf8(value) {
  return `=?UTF-8?B?${Buffer.from(String(value), 'utf8').toString('base64')}?=`;
}

function encodeAddress(address, displayName) {
  if (!displayName) return `<${address}>`;
  return `${encodeHeaderUtf8(displayName)} <${address}>`;
}

function generateMessageId(from) {
  const domain = String(from || '').split('@')[1] || 'local-dev-mcp.local';
  return `<${Date.now()}.${crypto.randomBytes(12).toString('hex')}@${domain}>`;
}

function buildMimeMessage({ from, fromName, to, subject, text, date, messageId }) {
  const body = String(text ?? '').replace(/\r?\n/g, '\r\n');
  const bodyBase64 = Buffer.from(body, 'utf8').toString('base64');
  const wrappedBody = (bodyBase64.match(/.{1,76}/g) || []).join('\r\n');
  return [
    `Date: ${(date || new Date()).toUTCString()}`,
    `Message-ID: ${messageId || generateMessageId(from)}`,
    `From: ${encodeAddress(from, fromName)}`,
    `To: ${encodeAddress(to)}`,
    `Subject: ${encodeHeaderUtf8(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrappedBody,
    ''
  ].join('\r\n');
}

class SmtpConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.timer = null;
    this.resolve = null;
    this.reject = null;
    this.onData = (chunk) => {
      this.buffer += chunk.toString('utf8');
      this._tryResolve();
    };
    this.onError = (err) => this._settle(err);
    this.onClose = () => this._settle(new Error('SMTP connection closed unexpectedly.'));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  _tryResolve() {
    if (!this.resolve) return;
    const lines = this.buffer.split('\r\n');
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i])) {
        const reply = { code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join('\r\n') };
        this.buffer = lines.slice(i + 1).join('\r\n');
        this._settle(null, reply);
        return;
      }
    }
  }

  _settle(err, reply) {
    if (!this.resolve && !this.reject) return;
    if (this.timer) clearTimeout(this.timer);
    const resolve = this.resolve;
    const reject = this.reject;
    this.resolve = null;
    this.reject = null;
    if (err) reject(err);
    else resolve(reply);
  }

  readReply(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.timer = setTimeout(() => this._settle(new Error('SMTP reply timed out.')), timeoutMs);
      this._tryResolve();
    });
  }

  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
  }

  destroy() {
    this.detach();
    this.socket.destroy();
  }
}

function connectSocket(host, port, secure) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    const readyEvent = secure ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('SMTP connect timed out.'));
    }, 20000);
    socket.once(readyEvent, () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function upgradeSocketToTls(socket, host) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername: host });
    const timer = setTimeout(() => {
      tlsSocket.destroy();
      reject(new Error('SMTP STARTTLS handshake timed out.'));
    }, 20000);
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function sendSmtpMail({ host, port, secure, user, password, fromName, from, to, subject, text, messageId = null }) {
  let socket = await connectSocket(host, port, secure);
  let conn = new SmtpConnection(socket);
  const expect = async (codes, label) => {
    const reply = await conn.readReply();
    if (!codes.includes(reply.code)) {
      throw new Error(`SMTP ${label} failed (${reply.code}): ${String(reply.text).slice(0, 160).replace(/\r?\n/g, ' ')}`);
    }
    return reply;
  };

  try {
    await expect([220], 'greeting');
    const hostname = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
    socket.write(`EHLO ${hostname}\r\n`);
    const ehlo = await expect([250], 'EHLO');

    if (!secure) {
      if (!/\bSTARTTLS\b/i.test(ehlo.text)) {
        throw new Error('SMTP server does not advertise STARTTLS.');
      }
      socket.write('STARTTLS\r\n');
      await expect([220], 'STARTTLS');
      conn.detach();
      socket = await upgradeSocketToTls(socket, host);
      conn = new SmtpConnection(socket);
      socket.write(`EHLO ${hostname}\r\n`);
      await expect([250], 'EHLO (TLS)');
    }

    socket.write('AUTH LOGIN\r\n');
    await expect([334], 'AUTH LOGIN');
    socket.write(`${Buffer.from(user, 'utf8').toString('base64')}\r\n`);
    await expect([334], 'AUTH username');
    socket.write(`${Buffer.from(password, 'utf8').toString('base64')}\r\n`);
    await expect([235], 'AUTH password');

    socket.write(`MAIL FROM:<${from}>\r\n`);
    await expect([250], 'MAIL FROM');
    socket.write(`RCPT TO:<${to}>\r\n`);
    await expect([250, 251], 'RCPT TO');
    socket.write('DATA\r\n');
    await expect([354], 'DATA');

    const message = buildMimeMessage({ from, fromName, to, subject, text, messageId });
    const dotStuffed = message.replace(/^\./gm, '..');
    socket.write(dotStuffed);
    socket.write('\r\n.\r\n');
    await expect([250], 'message body');

    socket.write('QUIT\r\n');
    await expect([221], 'QUIT').catch(() => {});
    conn.detach();
    socket.on('error', () => {});
    socket.end();
    socket.destroy();
    return { ok: true, host, port, secure: Boolean(secure), to };
  } catch (err) {
    try {
      conn.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function sendMail(config, { to, subject, text, messageId = null }) {
  const smtp = config.smtp || {};
  const host = smtp.host || 'smtp.qq.com';
  const user = smtp.user || config.smtpUser;
  const password = smtp.password || config.smtpPassword;
  const from = smtp.from || user;
  const fromName = smtp.fromName || 'zhengjianhua';
  if (!host || !user || !password) {
    throw new Error('SMTP is not configured (host, user and password are required).');
  }
  if (!to || typeof to !== 'string') {
    throw new Error('Mail recipient is required.');
  }

  if (smtp.port && smtp.secure !== undefined) {
    try {
      return await sendSmtpMail({
        host,
        port: smtp.port,
        secure: Boolean(smtp.secure),
        user,
        password,
        fromName,
        from,
        to,
        subject,
        text,
        messageId
      });
    } catch (err) {
      if (smtp.fallbackPort) {
        const fallback = await sendSmtpMail({
          host,
          port: smtp.fallbackPort,
          secure: Boolean(smtp.fallbackSecure),
          user,
          password,
          fromName,
          from,
          to,
          subject,
          text,
          messageId
        });
        return { ...fallback, fallbackFromError: err.message };
      }
      throw err;
    }
  }

  const attempts = [
    { port: 465, secure: true },
    { port: 587, secure: false }
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      return await sendSmtpMail({
        host,
        ...attempt,
        user,
        password,
        fromName,
        from,
        to,
        subject,
        text,
        messageId
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('SMTP send failed.');
}
