import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';

const SIMPLE_EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function isValidEmailAddress(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  if (/[\r\n\s<>,"';]/.test(trimmed)) return false;
  return SIMPLE_EMAIL_RE.test(trimmed);
}

export function redactSmtpSecrets(text, configOrSecrets = null) {
  let out = String(text ?? '');
  if (!out) return out;
  const candidates = new Set();
  const addSecret = (val) => {
    if (typeof val === 'string' && val.length > 0) {
      candidates.add(val);
      const b64 = Buffer.from(val, 'utf8').toString('base64');
      if (b64.length >= 4) candidates.add(b64);
    }
  };
  if (typeof configOrSecrets === 'string') {
    addSecret(configOrSecrets);
  } else if (Array.isArray(configOrSecrets)) {
    for (const item of configOrSecrets) addSecret(item);
  } else if (configOrSecrets && typeof configOrSecrets === 'object') {
    addSecret(configOrSecrets.smtp?.password);
    addSecret(configOrSecrets.smtpPassword);
  }
  for (const secret of candidates) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function encodeHeaderUtf8(value) {
  const safe = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  return `=?UTF-8?B?${Buffer.from(safe, 'utf8').toString('base64')}?=`;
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

    const resolvedMessageId = messageId || generateMessageId(from);
    const message = buildMimeMessage({ from, fromName, to, subject, text, messageId: resolvedMessageId });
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
    return { ok: true, host, port, secure: Boolean(secure), from, to, messageId: resolvedMessageId };
  } catch (err) {
    try {
      conn.destroy();
    } catch {
      // ignore
    }
    throw new Error(redactSmtpSecrets(err?.message || String(err), password));
  }
}

export async function sendMail(config, { to, subject, text, messageId = null }) {
  const smtp = config?.smtp || {};
  const host = String(smtp.host || 'smtp.qq.com').trim();
  const user = String(smtp.user || config?.smtpUser || '').trim();
  const password = smtp.password || config?.smtpPassword || '';
  const from = String(smtp.from || user).trim();
  const fromName = String(smtp.fromName || 'zhengjianhua').replace(/[\r\n]+/g, ' ').trim();
  const cleanTo = typeof to === 'string' ? to.trim() : '';
  const cleanSubject = String(subject ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!host || !user || !password) {
    throw new Error('SMTP is not configured in data/config.json (smtp.host, smtp.user, and smtp.password are required).');
  }
  if (!isValidEmailAddress(from)) {
    throw new Error('SMTP sender address is invalid.');
  }
  if (!isValidEmailAddress(cleanTo)) {
    throw new Error('Mail recipient must be a valid email address.');
  }
  if (!cleanSubject) {
    throw new Error('Mail subject is required.');
  }

  const resolvedMessageId = messageId || generateMessageId(from);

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
        to: cleanTo,
        subject: cleanSubject,
        text,
        messageId: resolvedMessageId
      });
    } catch (err) {
      if (smtp.fallbackPort) {
        try {
          const fallback = await sendSmtpMail({
            host,
            port: smtp.fallbackPort,
            secure: Boolean(smtp.fallbackSecure),
            user,
            password,
            fromName,
            from,
            to: cleanTo,
            subject: cleanSubject,
            text,
            messageId: resolvedMessageId
          });
          return {
            ...fallback,
            fallbackFromError: redactSmtpSecrets(err?.message || String(err), password)
          };
        } catch (fallbackErr) {
          throw new Error(redactSmtpSecrets(fallbackErr?.message || String(fallbackErr), password));
        }
      }
      throw new Error(redactSmtpSecrets(err?.message || String(err), password));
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
        to: cleanTo,
        subject: cleanSubject,
        text,
        messageId: resolvedMessageId
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(redactSmtpSecrets(lastError?.message || 'SMTP send failed.', password));
}
