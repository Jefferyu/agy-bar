import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listAccountsWithQuota } from '../src/account-quota.mjs';
import {
  ensureFreshAccessToken,
  extractGeminiFromAvailableModels,
  normalizeCloudTier,
  parseQuotaSummaryResponse,
  refreshAccountQuotas,
} from '../src/account-refresh.mjs';
import { readAccountSecretById, saveCurrentAccount } from '../src/account-store.mjs';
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
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
