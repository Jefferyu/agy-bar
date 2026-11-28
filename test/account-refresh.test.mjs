import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatAccountTable, listAccountsWithQuota, pickNextBestAccount } from '../src/account-quota.mjs';
import {
  ensureFreshAccessToken,
  extractGeminiFromAvailableModels,
  normalizeCloudTier,
  OAUTH_TOKEN_URL,
  parseQuotaSummaryResponse,
  refreshAccountQuotas,
} from '../src/account-refresh.mjs';
import { readAccountSecretById, saveCurrentAccount, setAccountWeight } from '../src/account-store.mjs';
import { configDir } from '../src/config.mjs';
import { createMemoryKeyring, writeActiveAgyCredential } from '../src/keyring.mjs';

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

function makeFakeToken({ email, sub, access, refresh, expiry }) {
  return JSON.stringify({
    token: {
      access_token: access,
      token_type: 'Bearer',
      refresh_token: refresh,
      expiry,
    },
    auth_method: 'consumer',
    id_token: makeFakeJwt({ email, sub }),
  });
}

test('refreshAccountQuotas refreshes expired OAuth token, caches project 24h, parses summary + fallback models, and isolates failures', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-refresh-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  try {
    const keyring = createMemoryKeyring();
    const now = Date.parse('2026-11-28T07:30:00Z');

    // Account 1: expired access_token -> must refresh via oauth2.googleapis.com/token and persist back to vault.
    const tok1 = makeFakeToken({
      email: 'ultra1@example.com',
      sub: 'sub-1',
      access: 'ya29.expired-1',
      refresh: '1//ref-1',
      expiry: '2026-11-28T06:00:00Z',
    });
    writeActiveAgyCredential(tok1, { home, keyring });
    const a1 = saveCurrentAccount({ alias: 'ultra1', baseDir, home, keyring, now }).account;

    // Account 2: valid access_token, summary omits Gemini -> falls back to fetchAvailableModels.
    const tok2 = makeFakeToken({
      email: 'pro2@example.com',
      sub: 'sub-2',
      access: 'ya29.valid-2',
      refresh: '1//ref-2',
      expiry: '2026-11-28T09:00:00Z',
    });
    writeActiveAgyCredential(tok2, { home, keyring });
    saveCurrentAccount({ alias: 'pro2', baseDir, home, keyring, now });

    // Account 3: fails with HTTP 403 -> isolated cleanly without breaking Account 1 & 2.
    const tok3 = makeFakeToken({
      email: 'free3@example.com',
      sub: 'sub-3',
      access: 'ya29.valid-3',
      refresh: '1//ref-3',
      expiry: '2026-11-28T09:00:00Z',
    });
    writeActiveAgyCredential(tok3, { home, keyring });
    saveCurrentAccount({ alias: 'free3', baseDir, home, keyring, now });

    const calls = [];
    const httpFn = async (url, opts = {}) => {
      calls.push({ url, auth: opts.headers?.Authorization || null });
      if (url.includes('oauth2.googleapis.com/token')) {
        assert.ok(String(opts.body).includes('refresh_token=1%2F%2Fref-1'));
        return {
          status: 200,
          json: {
            access_token: 'ya29.fresh-1',
            expires_in: 3600,
            token_type: 'Bearer',
          },
        };
      }
      if (url.endsWith(':loadCodeAssist')) {
        if (opts.headers.Authorization === 'Bearer ya29.fresh-1') {
          return {
            status: 200,
            json: {
              cloudaicompanionProject: 'proj-ultra-1',
              paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
            },
          };
        }
        if (opts.headers.Authorization === 'Bearer ya29.valid-2') {
          return {
            status: 200,
            json: {
              cloudaicompanionProject: { id: 'proj-pro-2' },
              currentTier: { id: 'g1-pro-tier' },
            },
          };
        }
        return {
          status: 403,
          json: { error: { message: 'Account not eligible for Code Assist' } },
        };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        if (opts.body.project === 'proj-ultra-1') {
          return {
            status: 200,
            json: {
              groups: [
                {
                  displayName: 'Gemini',
                  buckets: [
                    { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88, resetTime: '2026-11-28T11:30:00Z' },
                    { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.74, resetTime: '2026-12-04T07:00:00Z' },
                    { bucketId: 'argon-5h', window: '5h', remainingFraction: 0.1, resetTime: '2026-11-28T11:30:00Z' },
                  ],
                },
                {
                  displayName: 'Claude',
                  buckets: [
                    { bucketId: '3p-5h', window: '5h', remainingFraction: 0.95, resetTime: '2026-11-28T12:00:00Z' },
                    { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-12-04T07:00:00Z' },
                  ],
                },
              ],
            },
          };
        }
        if (opts.body.project === 'proj-pro-2') {
          return {
            status: 200,
            json: {
              groups: [
                {
                  displayName: 'Claude',
                  buckets: [
                    { bucketId: '3p-5h', window: '5h', remainingFraction: 0.4, resetTime: '2026-11-28T12:00:00Z' },
                  ],
                },
              ],
            },
          };
        }
      }
      if (url.endsWith(':fetchAvailableModels')) {
        return {
          status: 200,
          json: {
            models: {
              'gemini-4-neon': {
                quotaInfo: { remainingFraction: 0.62, resetTime: '2026-11-28T10:30:00Z' },
              },
              'gemini-4-argon': {
                quotaInfo: { remainingFraction: 0.05, resetTime: '2026-11-28T10:30:00Z' },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await refreshAccountQuotas({
      baseDir,
      home,
      keyring,
      proxyUrl: null,
      httpFn,
      jitterMs: 0,
      now,
    });

    assert.equal(res.refreshed.length, 2);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].alias, 'free3');
    assert.ok(res.failed[0].error.includes('Account not eligible'));
    assert.ok(!res.failed[0].error.includes('ya29.valid-3'));

    // Account 1 token was refreshed and persisted back into vault!
    const savedRaw1 = JSON.parse(readAccountSecretById(a1.id, { baseDir, keyring }));
    assert.equal(savedRaw1.token.access_token, 'ya29.fresh-1');

    // Quotas and tiers were written authoritatively!
    const rows = listAccountsWithQuota({ baseDir, now });
    const r1 = rows.find((r) => r.alias === 'ultra1');
    const r2 = rows.find((r) => r.alias === 'pro2');
    assert.equal(r1.tier, 'ULTRA');
    assert.equal(r1.gemini.fiveHourPct, 88);
    assert.equal(r1.gemini.weeklyPct, 74);
    assert.equal(r1.claude.fiveHourPct, 95);
    assert.equal(r2.tier, 'PRO');
    assert.equal(r2.gemini.fiveHourPct, 62);
    assert.equal(r2.claude.fiveHourPct, 40);

    // Second refresh of ultra1 reuses 24h cached projectId (zero loadCodeAssist call and zero OAuth refresh!).
    const callsBefore = calls.length;
    await refreshAccountQuotas({
      targets: ['ultra1'],
      baseDir,
      home,
      keyring,
      proxyUrl: null,
      httpFn,
      jitterMs: 0,
      now: now + 60_000,
    });
    const newCalls = calls.slice(callsBefore);
    assert.equal(newCalls.length, 1);
    assert.ok(newCalls[0].url.endsWith(':retrieveUserQuotaSummary'));

    // Direct helper unit assertions.
    assert.equal(normalizeCloudTier({ id: 'g1-ultra-tier' }), 'ULTRA');
    assert.equal(normalizeCloudTier({ id: 'free-tier' }), 'FREE');
    assert.equal(parseQuotaSummaryResponse({ groups: [] }), null);
    assert.equal(extractGeminiFromAvailableModels({ models: {} }, now), null);
    const freshCheck = await ensureFreshAccessToken(tok2, { httpFn, now });
    assert.equal(freshCheck.accessToken, 'ya29.valid-2');
    assert.equal(freshCheck.refreshedRaw, null);

    // Tier-aware auto-weight: untouched default slots got ULTRA=80 and PRO=60 automatically!
    assert.equal(r1.weight, 80);
    assert.equal(r2.weight, 60);

    // Explicit weight override is NEVER overwritten by subsequent refreshes.
    setAccountWeight('pro2', 95, { baseDir, now });
    await refreshAccountQuotas({
      targets: ['pro2'],
      baseDir,
      home,
      keyring,
      proxyUrl: null,
      httpFn,
      jitterMs: 0,
      now: now + 120_000,
    });
    const r2After = listAccountsWithQuota({ baseDir, now: now + 120_000 }).find((r) => r.alias === 'pro2');
    assert.equal(r2After.weight, 95);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('refreshAccountQuotas persists REVOKED status on invalid_grant and excludes revoked accounts from auto-pick', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-revoked-'));
  const baseDir = configDir(home);
  const keyring = createMemoryKeyring();
  const now = Date.parse('2026-11-28T12:00:00Z');

  try {
    const expiredRevoked = makeFakeToken({
      access: 'ya29.dead',
      refresh: '1//dead-refresh',
      expiry: '2026-11-28T10:00:00Z',
      email: 'dead@example.com',
      sub: 'sub-dead',
    });
    writeActiveAgyCredential(expiredRevoked, { home, keyring });
    saveCurrentAccount({ alias: 'dead-ultra', weight: 100, baseDir, home, keyring, now });

    const validHealthy = makeFakeToken({
      access: 'ya29.ok',
      refresh: '1//ok-refresh',
      expiry: '2026-11-28T14:00:00Z',
      email: 'alive@example.com',
      sub: 'sub-alive',
    });
    writeActiveAgyCredential(validHealthy, { home, keyring });
    saveCurrentAccount({ alias: 'alive-pro', weight: 60, baseDir, home, keyring, now });

    const httpFn = async (url) => {
      if (url === OAUTH_TOKEN_URL) {
        return {
          status: 400,
          json: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
        };
      }
      if (url.endsWith(':loadCodeAssist')) {
        return { status: 200, json: { cloudaicompanionProject: 'proj-ok', paidTier: { id: 'g1-pro-tier' } } };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          status: 200,
          json: {
            groups: [
              { buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.9, resetTime: '2026-11-28T17:00:00Z' }] },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await refreshAccountQuotas({ baseDir, home, keyring, proxyUrl: null, httpFn, jitterMs: 0, now });
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].alias, 'dead-ultra');
    assert.equal(res.failed[0].revoked, true);

    const rows = listAccountsWithQuota({ baseDir, now });
    const deadRow = rows.find((r) => r.alias === 'dead-ultra');
    assert.equal(deadRow.overallStatus, 'REVOKED');
    assert.equal(deadRow.authStatus, 'revoked');

    const table = formatAccountTable(rows, { color: false, now });
    assert.ok(table.includes('REVOKED'));
    assert.ok(table.includes('re-auth needed: agy-bar account add dead-ultra'));

    // Even with weight 100, dead-ultra is excluded from auto-selection!
    const pick = pickNextBestAccount(rows, { currentId: null, family: 'gemini' });
    assert.equal(pick?.account?.alias, 'alive-pro');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
