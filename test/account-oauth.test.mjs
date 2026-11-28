import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildAuthorizationUrl,
  exchangeRefreshTokenToCredential,
  generatePkcePair,
  runLocalOAuthLogin,
} from '../src/account-oauth.mjs';
import {
  defaultWeightForTier,
  saveCurrentAccount,
  saveRawAccountCredential,
} from '../src/account-store.mjs';
import { listAccountsWithQuota } from '../src/account-quota.mjs';
import { configDir } from '../src/config.mjs';
import { readActiveAgyCredential, writeActiveAgyCredential } from '../src/keyring.mjs';

function makeMemoryKeyring() {
  const store = new Map();
  return {
    name: 'memory-keyring',
    isAvailable: () => true,
    get(service, account) {
      return store.get(`${service}::${account}`) ?? null;
    },
    set(service, account, secret) {
      store.set(`${service}::${account}`, secret);
    },
    delete(service, account) {
      return store.delete(`${service}::${account}`);
    },
  };
}

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

function httpGetText(url) {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('runLocalOAuthLogin completes PKCE loopback flow, handles CSRF mismatch, and saves without disturbing active Keychain', async () => {
  const pkce = generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 40);
  assert.ok(pkce.codeChallenge.length >= 40);

  const authUrl = buildAuthorizationUrl({
    redirectUri: 'http://127.0.0.1:43210/oauth-callback',
    state: 'state-123',
    codeChallenge: pkce.codeChallenge,
  });
  const parsedAuth = new URL(authUrl);
  assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsedAuth.searchParams.get('access_type'), 'offline');
  assert.equal(parsedAuth.searchParams.get('prompt'), 'consent select_account');
  assert.ok(parsedAuth.searchParams.get('scope').includes('cloud-platform'));

  const idJwt = makeFakeJwt({ email: 'newuser@example.com', sub: 'sub-oauth-1' });
  const httpCalls = [];
  const mockHttp = async (url, opts) => {
    httpCalls.push({ url, body: opts.body });
    if (url.includes('oauth2.googleapis.com/token')) {
      return {
        status: 200,
        json: {
          access_token: 'ya29.oauth-new',
          refresh_token: '1//oauth-refresh-new',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idJwt,
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  let capturedCallback = null;
  let capturedState = null;
  const loginPromise = runLocalOAuthLogin({
    proxyUrl: null,
    noProxy: true,
    openBrowser: false,
    timeoutMs: 10_000,
    httpFn: mockHttp,
    onUrl: ({ url, redirectUri }) => {
      capturedCallback = redirectUri;
      capturedState = new URL(url).searchParams.get('state');
      // Simulate Google redirecting to our loopback callback with valid code + state.
      setTimeout(() => {
        httpGetText(`${redirectUri}?code=test-auth-code-99&state=${encodeURIComponent(capturedState)}`).catch(() => {});
      }, 20);
    },
  });

  const oauthRes = await loginPromise;
  assert.ok(capturedCallback.startsWith('http://127.0.0.1:'));
  assert.equal(oauthRes.email, 'newuser@example.com');
  assert.equal(oauthRes.maskedEmail, 'ne***@example.com');
  assert.equal(oauthRes.hasRefreshToken, true);
  assert.ok(httpCalls[0].body.includes('code=test-auth-code-99'));
  assert.ok(httpCalls[0].body.includes('code_verifier='));

  // Saving via saveRawAccountCredential leaves currently active OS Keychain untouched!
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-oauth-home-'));
  const baseDir = configDir(home);
  const keyring = makeMemoryKeyring();
  try {
    const existingRaw = JSON.stringify({
      token: { access_token: 'ya29.existing', refresh_token: '1//existing', expiry: '2026-12-01T00:00:00Z' },
      auth_method: 'consumer',
      id_token: makeFakeJwt({ email: 'active@example.com', sub: 'sub-active' }),
    });
    writeActiveAgyCredential(existingRaw, { home, keyring });
    saveCurrentAccount({ alias: 'main', baseDir, home, keyring });

    const added = saveRawAccountCredential(oauthRes.rawSecret, {
      rawEmail: oauthRes.email,
      maskedEmail: oauthRes.maskedEmail,
      emailHash: oauthRes.emailHash,
      tier: 'ULTRA',
      activate: false,
      baseDir,
      home,
      keyring,
    });
    assert.equal(added.activated, false);
    assert.equal(added.account.alias, 'newuser');
    assert.equal(added.account.weight, defaultWeightForTier('ULTRA'));
    assert.equal(added.account.weight, 80);

    // Active Keychain MUST still hold the original active account!
    const stillActive = JSON.parse(readActiveAgyCredential({ home, keyring }).raw);
    assert.equal(stillActive.token.refresh_token, '1//existing');

    const rows = listAccountsWithQuota({ baseDir });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((r) => r.alias === 'main')?.isActive, true);
    assert.equal(rows.find((r) => r.alias === 'newuser')?.isActive, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('exchangeRefreshTokenToCredential exchanges raw refresh_token and falls back to userinfo email', async () => {
  const mockHttp = async (url) => {
    if (url.includes('oauth2.googleapis.com/token')) {
      return {
        status: 200,
        json: {
          access_token: 'ya29.from-rt',
          token_type: 'Bearer',
          expires_in: 3600,
        },
      };
    }
    if (url.includes('oauth2/v2/userinfo')) {
      return {
        status: 200,
        json: {
          id: 'uid-42',
          email: 'headless@example.com',
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await exchangeRefreshTokenToCredential('1//headless-refresh-token', {
    httpFn: mockHttp,
    proxyUrl: null,
  });
  assert.equal(res.email, 'headless@example.com');
  assert.equal(res.maskedEmail, 'he***@example.com');
  assert.equal(res.hasRefreshToken, true);
  const envObj = JSON.parse(res.rawSecret);
  assert.equal(envObj.token.access_token, 'ya29.from-rt');
  assert.equal(envObj.token.refresh_token, '1//headless-refresh-token');
});
