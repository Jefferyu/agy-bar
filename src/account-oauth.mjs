import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import {
  buildCloudUserAgent,
  httpRequestJsonWithProxy,
  OAUTH_CLIENTS,
  OAUTH_TOKEN_URL,
} from './account-refresh.mjs';
import { decodeGoKeyringValue, decodeJwtClaimsUnsafe, maskEmail } from './account-store.mjs';
import { resolveEffectiveProxy } from './proxy.mjs';
import { hashAccountIdentifier } from './quota-sync.mjs';

export const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
export const OAUTH_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]);

export function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function buildAuthorizationUrl({
  clientId = OAUTH_CLIENTS.consumer.clientId,
  redirectUri,
  state,
  codeChallenge,
  scopes = OAUTH_SCOPES,
} = {}) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${OAUTH_AUTH_URL}?${params.toString()}`;
}

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

async function fetchUserInfoEmail(accessToken, { httpFn, proxyUrl, timeoutMs }) {
  try {
    const res = await httpFn(OAUTH_USERINFO_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': buildCloudUserAgent(),
      },
      proxyUrl,
      timeoutMs,
    });
    if (res.status >= 200 && res.status < 300 && res.json && typeof res.json === 'object') {
      const email = typeof res.json.email === 'string' && res.json.email.trim() ? res.json.email.trim() : null;
      const sub = typeof res.json.id === 'string' && res.json.id.trim() ? res.json.id.trim() : null;
      return { email, sub };
    }
  } catch {
    // Optional metadata lookup only.
  }
  return { email: null, sub: null };
}

function buildAgyCredentialEnvelope({ accessToken, refreshToken, tokenType, expiryIso, idToken, authMethod }) {
  return JSON.stringify({
    token: {
      access_token: accessToken,
      token_type: tokenType || 'Bearer',
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      expiry: expiryIso,
    },
    auth_method: authMethod === 'gcp' ? 'gcp' : 'consumer',
    ...(idToken ? { id_token: idToken } : {}),
  });
}

function sanitizeTokenError(res) {
  const msg = res?.json?.error_description || res?.json?.error?.message || res?.json?.error || '';
  if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 140);
  return `HTTP ${res?.status || 0}`;
}

export async function exchangeAuthorizationCode({
  code,
  redirectUri,
  codeVerifier,
  authMethod = 'consumer',
  httpFn = httpRequestJsonWithProxy,
  proxyUrl = null,
  now = Date.now(),
  timeoutMs = 15_000,
} = {}) {
  const client = OAUTH_CLIENTS[authMethod] || OAUTH_CLIENTS.consumer;
  const form = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    code: String(code || '').trim(),
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  }).toString();

  const res = await httpFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': buildCloudUserAgent(),
    },
    body: form,
    proxyUrl,
    timeoutMs,
  });

  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new Error(`OAuth code exchange failed (${sanitizeTokenError(res)})`);
  }

  const accessToken = String(res.json.access_token).trim();
  const refreshToken = typeof res.json.refresh_token === 'string' && res.json.refresh_token.trim()
    ? res.json.refresh_token.trim()
    : null;
  const idToken = typeof res.json.id_token === 'string' && res.json.id_token.trim() ? res.json.id_token.trim() : null;
  const expiresIn = Number(res.json.expires_in);
  const expiryIso = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(now + expiresIn * 1000).toISOString()
    : new Date(now + 3600_000).toISOString();

  let email = null;
  let sub = null;
  const claims = idToken ? decodeJwtClaimsUnsafe(idToken) : null;
  if (typeof claims?.email === 'string' && claims.email.trim()) email = claims.email.trim();
  if (typeof claims?.sub === 'string' && claims.sub.trim()) sub = claims.sub.trim();
  if (!email) {
    const info = await fetchUserInfoEmail(accessToken, { httpFn, proxyUrl, timeoutMs });
    if (info.email) email = info.email;
    if (!sub && info.sub) sub = info.sub;
  }

  const rawSecret = buildAgyCredentialEnvelope({
    accessToken,
    refreshToken,
    tokenType: res.json.token_type,
    expiryIso,
    idToken,
    authMethod,
  });

  return {
    rawSecret,
    email,
    maskedEmail: email ? maskEmail(email) : null,
    emailHash: email ? hashAccountIdentifier(email) : null,
    sub,
    hasRefreshToken: Boolean(refreshToken),
  };
}

export async function exchangeRefreshTokenToCredential(
  rawInput,
  {
    authMethod = 'consumer',
    httpFn = httpRequestJsonWithProxy,
    proxyUrl = null,
    now = Date.now(),
    timeoutMs = 15_000,
  } = {},
) {
  const trimmed = decodeGoKeyringValue(String(rawInput ?? '').trim());
  if (!trimmed) {
    throw new Error('Token input is empty.');
  }

  let refreshToken = null;
  let detectedMethod = authMethod;
  let existingEmail = null;

  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Token JSON could not be parsed.');
    }
    const tok = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
    refreshToken = String(tok.refresh_token || tok.refreshToken || '').trim() || null;
    if (String(parsed.auth_method || '').toLowerCase() === 'gcp') detectedMethod = 'gcp';
    if (typeof parsed.email === 'string' && parsed.email.trim()) existingEmail = parsed.email.trim();
    if (!refreshToken) {
      const accessToken = String(tok.access_token || tok.accessToken || '').trim();
      if (!accessToken) {
        throw new Error('Token JSON does not contain a refresh_token or access_token.');
      }
      return {
        rawSecret: trimmed,
        email: existingEmail,
        maskedEmail: existingEmail ? maskEmail(existingEmail) : null,
        emailHash: existingEmail ? hashAccountIdentifier(existingEmail) : null,
        sub: null,
        hasRefreshToken: false,
      };
    }
  } else {
    refreshToken = trimmed;
  }

  const client = OAUTH_CLIENTS[detectedMethod] || OAUTH_CLIENTS.consumer;
  const form = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }).toString();

  const res = await httpFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': buildCloudUserAgent(),
    },
    body: form,
    proxyUrl,
    timeoutMs,
  });

  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new Error(`Refresh token exchange failed (${sanitizeTokenError(res)})`);
  }

  const accessToken = String(res.json.access_token).trim();
  const nextRefresh =
    typeof res.json.refresh_token === 'string' && res.json.refresh_token.trim()
      ? res.json.refresh_token.trim()
      : refreshToken;
  const idToken = typeof res.json.id_token === 'string' && res.json.id_token.trim() ? res.json.id_token.trim() : null;
  const expiresIn = Number(res.json.expires_in);
  const expiryIso = Number.isFinite(expiresIn) && expiresIn > 0
    ? new Date(now + expiresIn * 1000).toISOString()
    : new Date(now + 3600_000).toISOString();

  let email = existingEmail;
  let sub = null;
  const claims = idToken ? decodeJwtClaimsUnsafe(idToken) : null;
  if (!email && typeof claims?.email === 'string' && claims.email.trim()) email = claims.email.trim();
  if (typeof claims?.sub === 'string' && claims.sub.trim()) sub = claims.sub.trim();
  if (!email) {
    const info = await fetchUserInfoEmail(accessToken, { httpFn, proxyUrl, timeoutMs });
    if (info.email) email = info.email;
    if (!sub && info.sub) sub = info.sub;
  }

  const rawSecret = buildAgyCredentialEnvelope({
    accessToken,
    refreshToken: nextRefresh,
    tokenType: res.json.token_type,
    expiryIso,
    idToken,
    authMethod: detectedMethod,
  });

  return {
    rawSecret,
    email,
    maskedEmail: email ? maskEmail(email) : null,
    emailHash: email ? hashAccountIdentifier(email) : null,
    sub,
    hasRefreshToken: Boolean(nextRefresh),
  };
}

export function openSystemBrowser(url, { platform = process.platform, spawnFn = spawn } = {}) {
  try {
    let child;
    if (platform === 'darwin') {
      child = spawnFn('open', [url], { detached: true, stdio: 'ignore' });
    } else if (platform === 'win32') {
      // Escape '&' for cmd /c start URL handling.
      const escaped = String(url).replaceAll('&', '^&');
      child = spawnFn('cmd', ['/c', 'start', '', escaped], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      child = spawnFn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

function renderCallbackHtml({ ok, title, detail }) {
  const accent = ok ? '#22c55e' : '#ef4444';
  const esc = (s) =>
    String(s ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px 34px;max-width:440px;text-align:center;box-shadow:0 12px 32px rgba(0,0,0,.35)}
h1{font-size:19px;margin:0 0 10px;color:${accent}}p{font-size:14px;line-height:1.5;color:#cbd5e1;margin:0}</style>
</head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p></div></body></html>`;
}

export async function runLocalOAuthLogin({
  authMethod = 'consumer',
  proxyConfig = null,
  proxyUrl = undefined,
  noProxy = false,
  openBrowser = true,
  timeoutMs = 180_000,
  httpFn = httpRequestJsonWithProxy,
  openBrowserFn = openSystemBrowser,
  onUrl = null,
  now = Date.now(),
} = {}) {
  let effectiveProxyUrl = proxyUrl ?? null;
  if (proxyUrl === undefined && !noProxy && proxyConfig) {
    const resolved = await resolveEffectiveProxy(proxyConfig, { noProxy });
    if (resolved.active && resolved.url) {
      effectiveProxyUrl = resolved.url;
    }
  }

  const client = OAUTH_CLIENTS[authMethod] || OAUTH_CLIENTS.consumer;
  const state = randomBytes(24).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();

  let server;
  let settled = false;

  return new Promise((resolvePromise, rejectPromise) => {
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      process.off('SIGINT', onSigInt);
      if (server) {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore close errors.
        }
      }
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onSigInt = () => {
      finishReject(new Error('OAuth sign-in cancelled by user.'));
    };
    process.on('SIGINT', onSigInt);

    server = createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/oauth-callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        const reqState = reqUrl.searchParams.get('state');
        const code = reqUrl.searchParams.get('code');

        if (errParam) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Sign-in cancelled',
              detail: `Google returned "${errParam}". You can close this tab and return to your terminal.`,
            }),
          );
          finishReject(new Error(`Google OAuth returned error: ${errParam}`));
          return;
        }

        if (!safeEqualStrings(reqState, state) || !code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Invalid OAuth callback',
              detail: 'Missing authorization code or state mismatch. Please retry "agy-bar account add".',
            }),
          );
          finishReject(new Error('Invalid OAuth callback (state mismatch or missing code).'));
          return;
        }

        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/oauth-callback`;
        const result = await exchangeAuthorizationCode({
          code,
          redirectUri,
          codeVerifier,
          authMethod,
          httpFn,
          proxyUrl: effectiveProxyUrl,
          now,
        });

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderCallbackHtml({
            ok: true,
            title: 'Antigravity account added to agy-bar',
            detail: `${result.maskedEmail ? `${result.maskedEmail} — ` : ''}You can close this tab and return to your terminal.`,
          }),
        );
        finishResolve({ ...result, proxyUsed: Boolean(effectiveProxyUrl) });
      } catch (err) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackHtml({
              ok: false,
              title: 'Token exchange failed',
              detail: `${err?.message || 'Unknown error'}. Check your proxy and retry.`,
            }),
          );
        } catch {
          // Ignore response write errors.
        }
        finishReject(err);
      }
    });

    server.once('error', finishReject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/oauth-callback`;
      const url = buildAuthorizationUrl({
        clientId: client.clientId,
        redirectUri,
        state,
        codeChallenge,
      });

      timer = setTimeout(() => {
        finishReject(new Error(`OAuth sign-in timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref?.();

      if (typeof onUrl === 'function') {
        onUrl({ url, redirectUri, port, proxyUsed: Boolean(effectiveProxyUrl) });
      }
      if (openBrowser) {
        openBrowserFn(url);
      }
    });
  });
}
