import fs from 'node:fs';
import crypto from 'node:crypto';
import { InvalidClientError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { OAUTH_STORE_FILE } from './config.js';
import { auditLog } from './audit.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare against dummy to avoid leaking length quickly while still returning false
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isTrustedStaticRedirectUri(uriStr) {
  try {
    const u = new URL(uriStr);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
      return true;
    }
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'google.com' ||
      host.endsWith('.google.com') ||
      host === 'googleusercontent.com' ||
      host.endsWith('.googleusercontent.com') ||
      host === 'google.dev' ||
      host.endsWith('.google.dev') ||
      host === 'gemini.google' ||
      host.endsWith('.gemini.google') ||
      host === 'zjh336.cn' ||
      host.endsWith('.zjh336.cn') ||
      host === 'oauth.pstmn.io'
    );
  } catch {
    return false;
  }
}

export class PersistentOAuthProvider {
  constructor(config) {
    this.config = config;
    this.pendingAuths = new Map();
    this.authCodes = new Map();
    this.store = this._loadStore();
    this._syncStaticClient();
    this._cleanupExpiredTokens();

    // Periodic cleanup every 10 minutes
    this._cleanupTimer = setInterval(() => {
      this._cleanupExpiredPending();
      this._cleanupExpiredTokens();
    }, 10 * 60 * 1000);
    this._cleanupTimer.unref();

    this._clientsStore = {
      getClient: async (clientId) => {
        return this.store.clients[clientId];
      },
      registerClient: async (clientInfo) => {
        this.store.clients[clientInfo.client_id] = clientInfo;
        this._saveStore();
        auditLog({
          event: 'oauth_register',
          clientId: clientInfo.client_id,
          clientName: clientInfo.client_name || null,
          redirectUris: clientInfo.redirect_uris,
          status: 'ok'
        });
        return clientInfo;
      }
    };
  }

  get clientsStore() {
    return this._clientsStore;
  }

  _loadStore() {
    if (fs.existsSync(OAUTH_STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(OAUTH_STORE_FILE, 'utf8'));
        return {
          clients: parsed.clients || {},
          accessTokens: parsed.accessTokens || {},
          refreshTokens: parsed.refreshTokens || {}
        };
      } catch {
        // fallback to fresh store if corrupted
      }
    }
    return { clients: {}, accessTokens: {}, refreshTokens: {} };
  }

  _saveStore() {
    const tmpFile = `${OAUTH_STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(this.store, null, 2), 'utf8');
    fs.renameSync(tmpFile, OAUTH_STORE_FILE);
  }

  _syncStaticClient() {
    const existing = this.store.clients[this.config.staticClientId];
    const mergedRedirects = Array.from(
      new Set([
        ...(this.config.staticRedirectUris || []),
        ...((existing && Array.isArray(existing.redirect_uris)) ? existing.redirect_uris : [])
      ])
    );

    this.store.clients[this.config.staticClientId] = {
      client_id: this.config.staticClientId,
      client_secret: this.config.staticClientSecret,
      client_id_issued_at: existing?.client_id_issued_at || Math.floor(Date.now() / 1000),
      client_secret_expires_at: 0,
      client_name: 'Static Backup Client (Gemini / Admin)',
      redirect_uris: mergedRedirects,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: 'mcp:tools'
    };
    this._saveStore();
  }

  ensureStaticClientRedirectUri(clientId, redirectUri) {
    if (clientId !== this.config.staticClientId || !redirectUri) return;
    const client = this.store.clients[clientId];
    if (!client) return;
    if (client.redirect_uris.includes(redirectUri)) return;
    if (isTrustedStaticRedirectUri(redirectUri)) {
      client.redirect_uris.push(redirectUri);
      this._saveStore();
      auditLog({
        event: 'oauth_static_redirect_added',
        clientId,
        redirectUri,
        status: 'ok'
      });
    }
  }

  _cleanupExpiredPending() {
    const now = Date.now();
    for (const [txId, tx] of this.pendingAuths.entries()) {
      if (now - tx.createdAt > 10 * 60 * 1000) {
        this.pendingAuths.delete(txId);
      }
    }
    const nowSec = Math.floor(now / 1000);
    for (const [code, rec] of this.authCodes.entries()) {
      if (rec.expiresAt < nowSec) {
        this.authCodes.delete(code);
      }
    }
  }

  _cleanupExpiredTokens() {
    const nowSec = Math.floor(Date.now() / 1000);
    let dirty = false;
    for (const [tok, rec] of Object.entries(this.store.accessTokens)) {
      if (!rec.expiresAt || rec.expiresAt < nowSec) {
        delete this.store.accessTokens[tok];
        dirty = true;
      }
    }
    for (const [tok, rec] of Object.entries(this.store.refreshTokens)) {
      if (!rec.expiresAt || rec.expiresAt < nowSec) {
        delete this.store.refreshTokens[tok];
        dirty = true;
      }
    }
    if (dirty) {
      this._saveStore();
    }
  }

  async authorize(client, params, res) {
    this._cleanupExpiredPending();
    const txId = crypto.randomUUID();
    this.pendingAuths.set(txId, {
      client,
      params,
      createdAt: Date.now(),
      attempts: 0
    });

    res.status(200)
      .type('html')
      .set('Cache-Control', 'no-store')
      .set('X-Frame-Options', 'DENY')
      .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
      .send(this._renderConsentHtml({ txId, client, params, errorMsg: null }));
  }

  handleAuthorizeConfirm(req, res) {
    this._cleanupExpiredPending();
    const { tx_id: txId, password, decision } = req.body || {};
    const tx = txId ? this.pendingAuths.get(txId) : null;

    if (!tx) {
      res.status(400).type('html').send(
        this._renderErrorHtml('授权会话不存在或已过期，请返回客户端重新发起授权。')
      );
      return;
    }

    const { client, params } = tx;

    if (decision === 'deny') {
      this.pendingAuths.delete(txId);
      auditLog({
        event: 'oauth_authorize',
        clientId: client.client_id,
        ip: req.ip,
        status: 'denied',
        reason: 'user_denied'
      });
      const redirect = new URL(params.redirectUri);
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('error_description', 'User denied authorization');
      if (params.state) redirect.searchParams.set('state', params.state);
      res.redirect(302, redirect.href);
      return;
    }

    if (!timingSafeEqualString(password || '', this.config.adminPassword)) {
      tx.attempts += 1;
      auditLog({
        event: 'oauth_authorize',
        clientId: client.client_id,
        ip: req.ip,
        status: 'denied',
        reason: 'invalid_password',
        attempt: tx.attempts
      });

      if (tx.attempts >= 5) {
        this.pendingAuths.delete(txId);
        const redirect = new URL(params.redirectUri);
        redirect.searchParams.set('error', 'access_denied');
        redirect.searchParams.set('error_description', 'Too many failed password attempts');
        if (params.state) redirect.searchParams.set('state', params.state);
        res.redirect(302, redirect.href);
        return;
      }

      res.status(401)
        .type('html')
        .set('Cache-Control', 'no-store')
        .set('X-Frame-Options', 'DENY')
        .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
        .send(
          this._renderConsentHtml({
            txId,
            client,
            params,
            errorMsg: `管理员密码错误，请重试（还可尝试 ${5 - tx.attempts} 次）`
          })
        );
      return;
    }

    // Approved
    this.pendingAuths.delete(txId);
    const code = crypto.randomBytes(24).toString('base64url');
    const nowSec = Math.floor(Date.now() / 1000);
    const scopes = params.scopes && params.scopes.length > 0 ? params.scopes : ['mcp:tools'];

    this.authCodes.set(code, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes,
      resource: params.resource ? params.resource.href : undefined,
      expiresAt: nowSec + 300
    });

    auditLog({
      event: 'oauth_authorize',
      clientId: client.client_id,
      ip: req.ip,
      scopes,
      status: 'approved'
    });

    const redirect = new URL(params.redirectUri);
    redirect.searchParams.set('code', code);
    if (params.state) {
      redirect.searchParams.set('state', params.state);
    }
    res.redirect(302, redirect.href);
  }

  async challengeForAuthorizationCode(client, authorizationCode) {
    const rec = this.authCodes.get(authorizationCode);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!rec || rec.expiresAt < nowSec) {
      throw new InvalidGrantError('Authorization code is invalid or expired');
    }
    if (rec.clientId !== client.client_id) {
      throw new InvalidClientError('Authorization code does not belong to this client');
    }
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(client, authorizationCode, _codeVerifier, redirectUri, resource) {
    const rec = this.authCodes.get(authorizationCode);
    this.authCodes.delete(authorizationCode);

    const nowSec = Math.floor(Date.now() / 1000);
    if (!rec || rec.expiresAt < nowSec) {
      throw new InvalidGrantError('Authorization code is invalid or expired');
    }
    if (rec.clientId !== client.client_id) {
      throw new InvalidClientError('Authorization code does not belong to this client');
    }
    if (redirectUri && !redirectUriMatches(redirectUri, rec.redirectUri)) {
      throw new InvalidGrantError('redirect_uri mismatch');
    }

    const effectiveResource = resource ? resource.href : rec.resource;
    const tokens = this._issueTokens(client.client_id, rec.scopes, effectiveResource);

    auditLog({
      event: 'oauth_token',
      grantType: 'authorization_code',
      clientId: client.client_id,
      scopes: rec.scopes,
      status: 'ok'
    });

    return tokens;
  }

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    const rec = this.store.refreshTokens[refreshToken];
    const nowSec = Math.floor(Date.now() / 1000);
    if (!rec || rec.expiresAt < nowSec) {
      if (rec) {
        delete this.store.refreshTokens[refreshToken];
        this._saveStore();
      }
      throw new InvalidGrantError('Refresh token is invalid or expired');
    }
    if (rec.clientId !== client.client_id) {
      throw new InvalidClientError('Refresh token does not belong to this client');
    }

    // Rotate refresh token
    delete this.store.refreshTokens[refreshToken];

    const grantedScopes = scopes && scopes.length > 0
      ? scopes.filter((s) => rec.scopes.includes(s))
      : rec.scopes;
    const effectiveResource = resource ? resource.href : rec.resource;
    const tokens = this._issueTokens(
      client.client_id,
      grantedScopes.length > 0 ? grantedScopes : rec.scopes,
      effectiveResource
    );

    auditLog({
      event: 'oauth_token',
      grantType: 'refresh_token',
      clientId: client.client_id,
      scopes: grantedScopes,
      status: 'ok'
    });

    return tokens;
  }

  _issueTokens(clientId, scopes, resource) {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = `mcp_at_${crypto.randomBytes(32).toString('base64url')}`;
    const refreshToken = `mcp_rt_${crypto.randomBytes(32).toString('base64url')}`;

    this.store.accessTokens[accessToken] = {
      clientId,
      scopes,
      resource,
      createdAt: nowSec,
      expiresAt: nowSec + this.config.accessTokenTtlSeconds
    };
    this.store.refreshTokens[refreshToken] = {
      clientId,
      scopes,
      resource,
      createdAt: nowSec,
      expiresAt: nowSec + this.config.refreshTokenTtlSeconds
    };
    this._saveStore();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: scopes.join(' ')
    };
  }

  async verifyAccessToken(token) {
    const rec = this.store.accessTokens[token];
    const nowSec = Math.floor(Date.now() / 1000);
    if (!rec) {
      throw new InvalidTokenError('Unknown access token');
    }
    if (!rec.expiresAt || rec.expiresAt < nowSec) {
      delete this.store.accessTokens[token];
      this._saveStore();
      throw new InvalidTokenError('Access token has expired');
    }
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes || ['mcp:tools'],
      expiresAt: rec.expiresAt,
      resource: rec.resource ? new URL(rec.resource) : undefined
    };
  }

  async revokeToken(client, request) {
    const { token } = request;
    let revoked = false;
    if (this.store.accessTokens[token]?.clientId === client.client_id) {
      delete this.store.accessTokens[token];
      revoked = true;
    }
    if (this.store.refreshTokens[token]?.clientId === client.client_id) {
      delete this.store.refreshTokens[token];
      revoked = true;
    }
    if (revoked) {
      this._saveStore();
    }
    auditLog({
      event: 'oauth_revoke',
      clientId: client.client_id,
      revoked,
      status: 'ok'
    });
  }

  _renderConsentHtml({ txId, client, params, errorMsg }) {
    const clientName = escapeHtml(client.client_name || client.client_id);
    const clientId = escapeHtml(client.client_id);
    const redirectUri = escapeHtml(params.redirectUri);
    const scopes = escapeHtml((params.scopes && params.scopes.length > 0 ? params.scopes : ['mcp:tools']).join(', '));
    const roots = escapeHtml(this.config.allowedRoots.join(' | '));
    const errorBanner = errorMsg
      ? `<div class="err">${escapeHtml(errorMsg)}</div>`
      : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Local Dev MCP — OAuth 授权确认</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 16px; }
  .card { width: 100%; max-width: 460px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 6px; font-size: 20px; color: #f8fafc; }
  .sub { margin: 0 0 18px; font-size: 13px; color: #94a3b8; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px 14px; font-size: 13px; margin-bottom: 18px; line-height: 1.6; word-break: break-all; }
  .meta b { color: #cbd5e1; }
  label { display: block; font-size: 13px; margin-bottom: 6px; color: #cbd5e1; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 16px; }
  input[type=password]:focus { outline: none; border-color: #38bdf8; }
  .err { background: #450a0a; border: 1px solid #dc2626; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
  .approve { background: #0284c7; color: #fff; }
  .approve:hover { background: #0369a1; }
  .deny { background: #334155; color: #e2e8f0; }
  .deny:hover { background: #475569; }
</style>
</head>
<body>
  <div class="card">
    <h1>授权访问本地开发 MCP</h1>
    <p class="sub">请确认以下客户端请求的访问权限，并输入管理员授权密码。</p>
    ${errorBanner}
    <div class="meta">
      <div><b>客户端：</b>${clientName}</div>
      <div><b>Client ID：</b><code>${clientId}</code></div>
      <div><b>回调地址：</b><code>${redirectUri}</code></div>
      <div><b>权限范围：</b><code>${scopes}</code></div>
      <div><b>白名单目录：</b><code>${roots}</code></div>
    </div>
    <form method="POST" action="/oauth/confirm">
      <input type="hidden" name="tx_id" value="${escapeHtml(txId)}" />
      <label for="password">管理员授权密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" placeholder="输入管理员密码以允许授权" autofocus />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">允许授权</button>
      </div>
    </form>
  </div>
</body>
</html>`;
  }

  _renderErrorHtml(message) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>授权失败</title></head>
<body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;">
  <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:24px;max-width:420px;">
    <h2 style="margin-top:0;color:#fca5a5;">授权会话无效</h2>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
  }
}
