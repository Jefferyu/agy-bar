import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractAccountKey,
  isBucketResetDue,
  isEpochSentinelReset,
  isWeeklyBucketBlocking,
  mergeQuotaSnapshots,
  quotaCachePath,
  readAllAccountQuotas,
  readSharedQuota,
  syncSharedQuota,
} from '../src/quota-sync.mjs';

test('syncSharedQuota propagates newer reset windows and lower same-window usage across idle terminals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-'));
  try {
    const now = Date.parse('2026-11-27T02:58:00Z');

    // Terminal B already refreshed into the new 5h window (94%, resets 07:15:16Z).
    const freshFromB = {
      'gemini-5h': { remaining_fraction: 0.938, reset_time: '2026-11-27T07:15:16Z', reset_in_seconds: 15436 },
      'gemini-weekly': { remaining_fraction: 0.632, reset_time: '2026-12-03T07:11:37Z', reset_in_seconds: 533617 },
      '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
    };
    const resB = syncSharedQuota(freshFromB, { baseDir: dir, now });
    assert.equal(resB['gemini-5h'].remaining_fraction, 0.938);

    // Terminal A is still sitting idle with a stale expired 0% window (02:11:37Z).
    const staleFromA = {
      'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T02:11:37Z', reset_in_seconds: 0 },
      'gemini-weekly': { remaining_fraction: 0.65, reset_time: '2026-12-03T07:11:37Z', reset_in_seconds: 533617 },
      '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 },
    };
    const resA = syncSharedQuota(staleFromA, { baseDir: dir, now: now + 10_000 });
    assert.equal(resA['gemini-5h'].remaining_fraction, 0.938);
    assert.equal(resA['gemini-5h'].reset_time, '2026-11-27T07:15:16Z');
    assert.equal(resA['gemini-5h'].reset_in_seconds, 15426);
    // Same weekly window: picks strictly lower 0.632 over stale 0.65.
    assert.equal(resA['gemini-weekly'].remaining_fraction, 0.632);

    // Terminal C is in the same 07:15:16Z window but hasn't made a call recently (stale 98.4%).
    const staleSameWindowC = {
      'gemini-5h': { remaining_fraction: 0.984, reset_time: '2026-11-27T07:15:16Z', reset_in_seconds: 15420 },
    };
    const mtimeBefore = statSync(quotaCachePath(dir)).mtimeMs;
    const resC = syncSharedQuota(staleSameWindowC, { baseDir: dir, now: now + 16_000 });
    assert.equal(resC['gemini-5h'].remaining_fraction, 0.938);
    // No unnecessary disk write when incoming payload had no fresher data.
    assert.equal(statSync(quotaCachePath(dir)).mtimeMs, mtimeBefore);

    // Terminal B completes another turn down to 91.2% -> updates shared cache.
    const newerFromB = {
      'gemini-5h': { remaining_fraction: 0.912, reset_time: '2026-11-27T07:15:16Z', reset_in_seconds: 15400 },
    };
    const resB2 = syncSharedQuota(newerFromB, { baseDir: dir, now: now + 36_000 });
    assert.equal(resB2['gemini-5h'].remaining_fraction, 0.912);
    const resA2 = syncSharedQuota(staleFromA, { baseDir: dir, now: now + 40_000 });
    assert.equal(resA2['gemini-5h'].remaining_fraction, 0.912);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles epoch-zero sentinels, weekly cap blocking, and account key isolation without storing PII', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-edge-'));
  try {
    const now = Date.parse('2026-11-27T03:00:00Z');

    // Epoch sentinel 1970-01-01 is NOT due.
    const unusedClaude = { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z', reset_in_seconds: 0 };
    assert.equal(isEpochSentinelReset(unusedClaude), true);
    assert.equal(isBucketResetDue(unusedClaude, now), false);

    // Active Claude window in another terminal overrides unused 1970 sentinel.
    syncSharedQuota(
      { '3p-5h': { remaining_fraction: 0.72, reset_time: '2026-11-27T06:00:00Z', reset_in_seconds: 10800 } },
      { baseDir: dir, now },
    );
    const adopted = syncSharedQuota({ '3p-5h': unusedClaude }, { baseDir: dir, now: now + 5_000 });
    assert.equal(adopted['3p-5h'].remaining_fraction, 0.72);
    assert.equal(adopted['3p-5h'].reset_time, '2026-11-27T06:00:00Z');

    // Weekly cap blocking helper.
    const weeklyHasQuota = {
      'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T02:55:00Z' },
      'gemini-weekly': { remaining_fraction: 0.65, reset_time: '2026-12-03T07:11:37Z' },
    };
    assert.equal(isBucketResetDue(weeklyHasQuota['gemini-5h'], now), true);
    assert.equal(isWeeklyBucketBlocking('gemini-5h', weeklyHasQuota, now), false);

    const weeklyExhausted = {
      'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T02:55:00Z' },
      'gemini-weekly': { remaining_fraction: 0, reset_time: '2026-12-03T07:11:37Z' },
    };
    assert.equal(isWeeklyBucketBlocking('gemini-5h', weeklyExhausted, now), true);

    // Account key hashes email (never plaintext on disk) and isolates accounts.
    const keyA = extractAccountKey({ email: 'Alice@Example.com' });
    const keyA2 = extractAccountKey({ user_email: 'alice@example.com' });
    const keyB = extractAccountKey({ email: 'bob@example.com' });
    assert.equal(keyA, keyA2);
    assert.notEqual(keyA, keyB);
    assert.ok(!keyA.includes('alice'));

    const isoDir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-acct-'));
    try {
      syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 0.2, reset_time: '2026-11-27T07:00:00Z' } },
        { baseDir: isoDir, now, accountKey: keyA },
      );
      const rawDisk = readFileSync(quotaCachePath(isoDir), 'utf8');
      assert.ok(!rawDisk.toLowerCase().includes('alice'));

      const bobMerged = syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 0.95, reset_time: '2026-11-27T07:00:00Z' } },
        { baseDir: isoDir, now, accountKey: keyB },
      );
      assert.equal(bobMerged['gemini-5h'].remaining_fraction, 0.95);
    } finally {
      rmSync(isoDir, { recursive: true, force: true });
    }

    // mergeQuotaSnapshots picks freshest across multiple session objects.
    const merged = mergeQuotaSnapshots(
      [
        {
          observedAt: now,
          quota: { 'gemini-5h': { remaining: 0.98, reset_time: '2026-11-27T07:15:16Z' } },
        },
        {
          observedAt: now - 30_000,
          quota: { 'gemini-5h': { remaining: 0.94, reset_time: '2026-11-27T07:15:16Z' } },
        },
      ],
      now,
    );
    assert.equal(merged['gemini-5h'].remaining_fraction, 0.94);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('strictly isolates default and named accounts so top-level cache never leaks 100% across accounts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-strict-'));
  try {
    const now = Date.parse('2026-11-30T10:00:00Z');
    const keyA = extractAccountKey({ email: 'main@example.com' });
    const keyB = extractAccountKey({ email: 'fresh-alt@example.com' });

    // Direction A: Account B writes 100% with later reset times; an unidentified ('default') session must NOT inherit it.
    syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-30T13:41:00Z' },
        'gemini-weekly': { remaining_fraction: 1, reset_time: '2026-12-07T08:00:00Z' },
      },
      { baseDir: dir, now, accountKey: keyB },
    );

    assert.equal(readSharedQuota({ baseDir: dir, now, accountKey: 'default' }), null);
    // Global monitor fallback still works when explicitly opted in.
    const globalFallback = readSharedQuota({ baseDir: dir, now, accountKey: 'default', allowTopLevelFallback: true });
    assert.equal(globalFallback?.accountKey, keyB);
    assert.equal(globalFallback?.buckets['gemini-5h']?.remaining_fraction, 1);

    const defaultLive = syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 0.4719, reset_time: '2026-11-30T13:33:00Z' },
        'gemini-weekly': { remaining_fraction: 0.0642, reset_time: '2026-12-02T16:38:00Z' },
      },
      { baseDir: dir, now: now + 5_000, accountKey: 'default' },
    );
    assert.equal(defaultLive['gemini-5h'].remaining_fraction, 0.4719);
    assert.equal(defaultLive['gemini-weekly'].remaining_fraction, 0.0642);
    // Writing 'default' must NOT clobber Account B's isolated entry.
    const allAfterDefault = readAllAccountQuotas({ baseDir: dir, now: now + 5_000 });
    assert.equal(allAfterDefault[keyB].buckets['gemini-5h'].remaining_fraction, 1);
    assert.equal(allAfterDefault.default.buckets['gemini-5h'].remaining_fraction, 0.4719);

    // Direction B: Legacy v1 cache under 'default' must NOT leak into a newly seen named account keyA.
    const legacyDir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-v1-'));
    try {
      writeFileSync(
        quotaCachePath(legacyDir),
        JSON.stringify({
          version: 1,
          accountKey: 'default',
          updatedAt: now,
          buckets: {
            'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-30T13:41:00Z', reset_ts: Date.parse('2026-11-30T13:41:00Z'), observedAt: now },
            'gemini-weekly': { remaining_fraction: 1, reset_time: '2026-12-07T08:00:00Z', reset_ts: Date.parse('2026-12-07T08:00:00Z'), observedAt: now },
          },
        }),
        'utf8',
      );
      assert.equal(readSharedQuota({ baseDir: legacyDir, now, accountKey: keyA }), null);
      const resA = syncSharedQuota(
        {
          'gemini-5h': { remaining_fraction: 0.4719, reset_time: '2026-11-30T13:33:00Z' },
          'gemini-weekly': { remaining_fraction: 0.0642, reset_time: '2026-12-02T16:38:00Z' },
        },
        { baseDir: legacyDir, now: now + 2_000, accountKey: keyA },
      );
      assert.equal(resA['gemini-5h'].remaining_fraction, 0.4719);
      assert.equal(resA['gemini-weekly'].remaining_fraction, 0.0642);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }

    // Direction C: Background import seeding (updateTopLevel: false) preserves active top-level accountKey.
    const importDir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-import-'));
    try {
      syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 0.47, reset_time: '2026-11-30T13:33:00Z' } },
        { baseDir: importDir, now, accountKey: keyA },
      );
      syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-30T13:41:00Z' } },
        { baseDir: importDir, now: now + 1_000, accountKey: keyB, updateTopLevel: false },
      );
      const raw = JSON.parse(readFileSync(quotaCachePath(importDir), 'utf8'));
      assert.equal(raw.accountKey, keyA);
      assert.equal(raw.buckets['gemini-5h'].remaining_fraction, 0.47);
      assert.equal(raw.accounts[keyB].buckets['gemini-5h'].remaining_fraction, 1);
    } finally {
      rmSync(importDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-heals conflicting unexpired active windows, backward clock skew, and preserves minute-jitter same-window sync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-heal-'));
  try {
    const now = Date.parse('2026-11-30T10:00:00Z');
    const key = extractAccountKey({ email: 'solo@example.com' });

    // 1) Poisoned / external-switch cache: 100% with later future resets (3h41m / 6d22h).
    syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-30T13:41:00Z' },
        'gemini-weekly': { remaining_fraction: 1, reset_time: '2026-12-07T08:00:00Z' },
      },
      { baseDir: dir, now, accountKey: key },
    );

    // 2) Live AGY reports real unexpired active windows (47.19% in 3h33m, 6.42% in 2d6h38m).
    // Must immediately override & self-heal cache instead of locking at 100% for 6 hours.
    const healed = syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 0.4719, reset_time: '2026-11-30T13:33:00Z' },
        'gemini-weekly': { remaining_fraction: 0.0642, reset_time: '2026-12-02T16:38:00Z' },
      },
      { baseDir: dir, now: now + 10_000, accountKey: key },
    );
    assert.equal(healed['gemini-5h'].remaining_fraction, 0.4719);
    assert.equal(healed['gemini-weekly'].remaining_fraction, 0.0642);
    const cachedAfterHeal = readSharedQuota({ baseDir: dir, now: now + 10_000, accountKey: key });
    assert.equal(cachedAfterHeal?.buckets['gemini-5h']?.remaining_fraction, 0.4719);
    assert.equal(cachedAfterHeal?.buckets['gemini-weekly']?.remaining_fraction, 0.0642);

    // 3) Same active window with minute-truncation jitter (42s apart) still picks strictly lower remaining_fraction.
    const idleWithJitter = syncSharedQuota(
      { 'gemini-5h': { remaining_fraction: 0.98, reset_time: '2026-11-30T13:33:42Z' } },
      { baseDir: dir, now: now + 20_000, accountKey: key },
    );
    assert.equal(idleWithJitter['gemini-5h'].remaining_fraction, 0.4719);

    // 4) Backward clock skew (cached observedAt in the future) is immediately discarded in favor of live incoming.
    const skewDir = mkdtempSync(join(tmpdir(), 'agy-bar-quota-skew-'));
    try {
      syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 1, reset_time: '2026-11-30T13:41:00Z' } },
        { baseDir: skewDir, now: now + 2 * 60 * 60 * 1000, accountKey: key },
      );
      const afterSkew = syncSharedQuota(
        { 'gemini-5h': { remaining_fraction: 0.47, reset_time: '2026-11-30T13:33:00Z' } },
        { baseDir: skewDir, now, accountKey: key },
      );
      assert.equal(afterSkew['gemini-5h'].remaining_fraction, 0.47);
    } finally {
      rmSync(skewDir, { recursive: true, force: true });
    }

    // 5) mergeQuotaSnapshots picks the more recently observed snapshot when active windows conflict, regardless of order.
    const mergedConflict = mergeQuotaSnapshots(
      [
        {
          observedAt: now + 60_000,
          quota: { 'gemini-weekly': { remaining: 0.0642, reset_time: '2026-12-02T16:38:00Z' } },
        },
        {
          observedAt: now,
          quota: { 'gemini-weekly': { remaining: 1, reset_time: '2026-12-07T08:00:00Z' } },
        },
      ],
      now + 60_000,
    );
    assert.equal(mergedConflict['gemini-weekly'].remaining_fraction, 0.0642);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
