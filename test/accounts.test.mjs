import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeSwapHint,
  evaluateFamilyQuota,
  findAutoSwitchCandidate,
  formatAccountTable,
  listAccountsWithQuota,
  maybeAutoSwitchAccount,
  pickNextBestAccount,
  sanitizeAccountForJson,
} from '../src/account-quota.mjs';
import { applyConfigCommand, loadConfig } from '../src/config.mjs';
import { renderStatusline } from '../src/render.mjs';
import {
  accountIndexPath,
  accountLockPath,
  accountsDir,
  accountVaultFilePath,
  exportEncryptedBackup,
  importEncryptedBackup,
  maskEmail,
  parseAgyTokenPayload,
  prepareForNewAccountLogin,
  removeAccount,
  renameAccount,
  restorePreservedLogin,
  saveCurrentAccount,
  setAccountWeight,
  switchToAccount,
  syncActiveAccountBeforeLaunch,
  updateAccountRefreshMetadata,
} from '../src/account-store.mjs';
import { createMemoryKeyring, readActiveAgyCredential, writeActiveAgyCredential } from '../src/keyring.mjs';
import { hashAccountIdentifier, readAllAccountQuotas, syncSharedQuota } from '../src/quota-sync.mjs';

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.fakesig`;
}

function makeFakeToken({ email, sub, access, refresh, expiry = '2026-11-27T12:00:00Z' }) {
  return JSON.stringify({
    token: {
      access_token: access,
      token_type: 'Bearer',
      refresh_token: refresh,
      expiry,
    },
    auth_method: 'oauth',
    id_token: makeFakeJwt({ email, sub }),
  });
}

test('account save, switch with hourly refresh writeback, atomic rollback, rename, and remove', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-acct-home-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  try {
    const keyring = createMemoryKeyring();
    const tokA1 = makeFakeToken({ email: 'alice@example.com', sub: 'sub-a', access: 'acc-a-v1', refresh: 'ref-a' });
    const tokA2 = makeFakeToken({ email: 'alice@example.com', sub: 'sub-a', access: 'acc-a-v2-refreshed', refresh: 'ref-a' });
    const tokB1 = makeFakeToken({ email: 'bob@example.com', sub: 'sub-b', access: 'acc-b-v1', refresh: 'ref-b' });

    // Save Account A ("work") into keychain vault.
    writeActiveAgyCredential(tokA1, { home, keyring });
    const savedA = saveCurrentAccount({ alias: 'work', baseDir, home, keyring, now: 1000 });
    assert.equal(savedA.action, 'saved');
    assert.equal(savedA.account.alias, 'work');
    assert.equal(savedA.account.maskedEmail, 'al***@example.com');
    assert.equal(savedA.account.storageBackend, 'keychain');
    // Plaintext email must never be written to index.json.
    const indexRaw = readFileSync(accountIndexPath(baseDir), 'utf8');
    assert.ok(!indexRaw.toLowerCase().includes('alice@example.com'));
    assert.ok(!indexRaw.includes('acc-a-v1'));
    assert.equal(existsSync(accountVaultFilePath(baseDir)), false);

    // Save Account B ("alt1").
    writeActiveAgyCredential(tokB1, { home, keyring });
    const savedB = saveCurrentAccount({ alias: 'alt1', baseDir, home, keyring, now: 2000 });
    assert.equal(savedB.action, 'saved');
    assert.equal(savedB.account.alias, 'alt1');

    // Duplicate alias collision throws unless --force.
    assert.throws(
      () => saveCurrentAccount({ alias: 'work', baseDir, home, keyring, now: 2500 }),
      /already assigned to another account/,
    );

    // Switch B -> A.
    const swToA = switchToAccount('work', { baseDir, home, keyring, now: 3000 });
    assert.equal(swToA.account.alias, 'work');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokA1);

    // Simulate hourly background agy refresh on A (same refresh_token, new access_token).
    writeActiveAgyCredential(tokA2, { home, keyring });

    // Switch A -> B: must write back A's refreshed token before swapping to B!
    const swToB = switchToAccount('alt1', { baseDir, home, keyring, now: 4000 });
    assert.equal(swToB.fromAlias, 'work');
    assert.equal(swToB.wroteBackOutgoing, true);
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokB1);

    // Switch back B -> A: must restore A's REFRESHED token (tokA2), not stale tokA1!
    switchToAccount('work', { baseDir, home, keyring, now: 5000 });
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokA2);

    // Atomic rollback if writing active credential fails during switch.
    const flakyKeyring = {
      ...keyring,
      set(service, account, secret, opts) {
        if (service === 'gemini' && secret === tokB1) {
          throw new Error('simulated keychain lock error');
        }
        return keyring.set(service, account, secret, opts);
      },
    };
    assert.throws(
      () => switchToAccount('alt1', { baseDir, home, keyring: flakyKeyring, now: 5500 }),
      /Failed to activate account "alt1"/,
    );
    // Outgoing credential (tokA2) must still be intact after rollback!
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokA2);

    // Rename and remove.
    const ren = renameAccount('alt1', 'backup-pro', { baseDir, now: 6000 });
    assert.equal(ren.oldAlias, 'alt1');
    assert.equal(ren.newAlias, 'backup-pro');

    const rem = removeAccount('backup-pro', { baseDir, keyring, now: 7000 });
    assert.equal(rem.removed, true);
    assert.equal(rem.remaining, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('multi-terminal drift guard repairs background refresh overwrite without clobbering untracked logins', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-drift-home-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  try {
    // 1) Zero-touch fast path when multi-account is never configured.
    let keyringTouched = false;
    const guardKeyring = {
      isAvailable: () => {
        keyringTouched = true;
        return true;
      },
    };
    const unused = syncActiveAccountBeforeLaunch({ baseDir, home, keyring: guardKeyring });
    assert.equal(unused.active, false);
    assert.equal(unused.reason, 'unused');
    assert.equal(keyringTouched, false);

    // 2) Configure two accounts: work (A) and alt1 (B), with B active.
    const keyring = createMemoryKeyring();
    const tokA1 = makeFakeToken({ email: 'a@example.com', sub: 'sub-a', access: 'a1', refresh: 'ref-a' });
    const tokA2 = makeFakeToken({ email: 'a@example.com', sub: 'sub-a', access: 'a2-bg-refresh', refresh: 'ref-a' });
    const tokB1 = makeFakeToken({ email: 'b@example.com', sub: 'sub-b', access: 'b1', refresh: 'ref-b' });
    const tokUnknown = makeFakeToken({ email: 'new@example.com', sub: 'sub-new', access: 'n1', refresh: 'ref-new' });

    writeActiveAgyCredential(tokA1, { home, keyring });
    saveCurrentAccount({ alias: 'work', baseDir, home, keyring, now: 1000 });
    writeActiveAgyCredential(tokB1, { home, keyring });
    saveCurrentAccount({ alias: 'alt1', baseDir, home, keyring, now: 2000 });

    // Background old agy terminal running Account A refreshes and overwrites active credential with tokA2!
    writeActiveAgyCredential(tokA2, { home, keyring });

    const repaired = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 3000 });
    assert.equal(repaired.synced, true);
    assert.equal(repaired.repairedFrom, 'work');
    assert.equal(repaired.alias, 'alt1');
    // Active credential is restored back to alt1 (tokB1)...
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokB1);
    // ...AND Account A's refreshed tokA2 was safely preserved in vault!
    switchToAccount('work', { baseDir, home, keyring, now: 4000 });
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokA2);

    // 3) If user logs into a brand-new untracked account manually, drift guard must NOT clobber it!
    writeActiveAgyCredential(tokUnknown, { home, keyring });
    const untouched = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 5000 });
    assert.equal(untouched.synced, false);
    assert.equal(untouched.reason, 'untracked-login');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokUnknown);

    // 4) External `/login` into an existing saved account (new refresh_token) must be ADOPTED, never reverted!
    switchToAccount('alt1', { baseDir, home, keyring, now: 5500 });
    const tokAFreshLogin = makeFakeToken({ email: 'a@example.com', sub: 'sub-a', access: 'a3-fresh', refresh: 'ref-a-brand-new' });
    writeActiveAgyCredential(tokAFreshLogin, { home, keyring });
    const adoptedLogin = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 6000 });
    assert.equal(adoptedLogin.synced, false);
    assert.equal(adoptedLogin.adoptedExternal, true);
    assert.equal(adoptedLogin.alias, 'work');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokAFreshLogin);

    // 5) External switcher (e.g. Cockpit Tools) writing an unchanged stored token for another saved slot is ADOPTED, never reverted!
    writeActiveAgyCredential(tokB1, { home, keyring });
    const adoptedCockpit = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 6500 });
    assert.equal(adoptedCockpit.synced, false);
    assert.equal(adoptedCockpit.adoptedExternal, true);
    assert.equal(adoptedCockpit.alias, 'alt1');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokB1);

    // 6) With session telemetry present: refreshed token for an account with NO live session is adopted as external switch,
    //    whereas a refreshed token for an account WITH a live running session IS repaired as genuine background drift!
    const sessionsDirPath = join(baseDir, 'sessions');
    mkdirSync(sessionsDirPath, { recursive: true });
    writeFileSync(
      join(sessionsDirPath, 'sess-dead.json'),
      JSON.stringify({ sessionId: 'sess-dead', accountId: 'non-matching', updatedAt: 7000, lastTabHostPid: 999999 }),
      'utf8',
    );
    const tokAFresh2 = makeFakeToken({ email: 'a@example.com', sub: 'sub-a', access: 'a4-ext-refresh', refresh: 'ref-a-brand-new' });
    writeActiveAgyCredential(tokAFresh2, { home, keyring });
    const adoptedNoLive = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 7500 });
    assert.equal(adoptedNoLive.synced, false);
    assert.equal(adoptedNoLive.adoptedExternal, true);
    assert.equal(adoptedNoLive.alias, 'work');

    // Now switch to alt1, mark work as having a LIVE running session (process.pid), and simulate background refresh by work.
    switchToAccount('alt1', { baseDir, home, keyring, now: 8000 });
    const workRow = listAccountsWithQuota({ baseDir, now: 8000 }).find((r) => r.alias === 'work');
    writeFileSync(
      join(sessionsDirPath, 'sess-live-work.json'),
      JSON.stringify({ sessionId: 'sess-live-work', accountId: workRow.id, updatedAt: 8100, lastTabHostPid: process.pid }),
      'utf8',
    );
    const tokABgRefresh = makeFakeToken({ email: 'a@example.com', sub: 'sub-a', access: 'a5-bg', refresh: 'ref-a-brand-new' });
    writeActiveAgyCredential(tokABgRefresh, { home, keyring });
    const repairedLive = syncActiveAccountBeforeLaunch({ baseDir, home, keyring, now: 8200 });
    assert.equal(repairedLive.synced, true);
    assert.equal(repairedLive.repairedFrom, 'work');
    assert.equal(repairedLive.alias, 'alt1');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokB1);

    // 7) Read-only quota refresh (`updateAccountRefreshMetadata`) must NEVER clobber a different active Keychain login!
    const altRow = listAccountsWithQuota({ baseDir, now: 8200 }).find((r) => r.alias === 'alt1');
    writeActiveAgyCredential(tokUnknown, { home, keyring });
    const tokBRefreshed = makeFakeToken({ email: 'b@example.com', sub: 'sub-b', access: 'b2-quota-refresh', refresh: 'ref-b' });
    updateAccountRefreshMetadata(altRow.id, { rawSecret: tokBRefreshed, baseDir, home, keyring, now: 8500 });
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokUnknown);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('headless file-vault fallback (0600), stale lock recovery, prepare/restore login, and AES-256-GCM backup/restore', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-vault-home-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  const home2 = mkdtempSync(join(tmpdir(), 'agy-bar-vault-home2-'));
  const baseDir2 = join(home2, '.gemini', 'config', 'agy-bar');
  try {
    const noKeyring = createMemoryKeyring({}, { available: false });
    const tok1 = makeFakeToken({ email: 'headless@example.com', sub: 'sub-h', access: 'h-acc', refresh: 'h-ref' });
    writeActiveAgyCredential(tok1, { home, keyring: noKeyring });

    // Plant a stale lockfile with a dead PID and old timestamp to verify automatic recovery.
    mkdirSync(accountsDir(baseDir), { recursive: true });
    writeFileSync(
      accountLockPath(baseDir),
      JSON.stringify({ pid: 999999, host: 'stale-host', createdAt: Date.now() - 60_000 }) + '\n',
      'utf8',
    );

    const saved = saveCurrentAccount({ alias: 'ssh-box', baseDir, home, keyring: noKeyring, now: 1000 });
    assert.equal(saved.account.storageBackend, 'file');
    const vaultPath = accountVaultFilePath(baseDir);
    assert.equal(existsSync(vaultPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(vaultPath).mode & 0o777, 0o600);
    }

    // Prepare for new login preserves current & clears active; restore puts it back if user cancels.
    const { preserved } = prepareForNewAccountLogin({ baseDir, home, keyring: noKeyring, now: 2000 });
    assert.equal(preserved.alias, 'ssh-box');
    assert.equal(readActiveAgyCredential({ home, keyring: noKeyring }), null);
    assert.equal(restorePreservedLogin(preserved, { home, keyring: noKeyring }), true);
    assert.equal(readActiveAgyCredential({ home, keyring: noKeyring }).raw, tok1);

    // AES-256-GCM encrypted backup & restore onto a new machine with OS keyring.
    const envelope = exportEncryptedBackup({ passphrase: 'correct-horse-battery', baseDir, keyring: noKeyring, now: 3000 });
    assert.equal(envelope.format, 'agy-bar-vault-backup');
    assert.equal(envelope.cipher, 'aes-256-gcm');
    assert.equal(envelope.count, 1);
    const envelopeStr = JSON.stringify(envelope);
    assert.ok(!envelopeStr.includes('h-acc'));
    assert.ok(!envelopeStr.includes('h-ref'));
    assert.ok(!envelopeStr.includes('headless@example.com'));

    const targetKeyring = createMemoryKeyring();
    assert.throws(
      () => importEncryptedBackup(envelope, { passphrase: 'wrong-passphrase', baseDir: baseDir2, keyring: targetKeyring }),
      /Failed to decrypt backup/,
    );

    const restored = importEncryptedBackup(envelope, {
      passphrase: 'correct-horse-battery',
      baseDir: baseDir2,
      keyring: targetKeyring,
      now: 4000,
    });
    assert.deepEqual(restored.imported, ['ssh-box']);
    assert.equal(restored.total, 1);

    switchToAccount('ssh-box', { baseDir: baseDir2, home: home2, keyring: targetKeyring, now: 5000 });
    assert.equal(readActiveAgyCredential({ home: home2, keyring: targetKeyring }).raw, tok1);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(home2, { recursive: true, force: true });
  }
});

test('multi-account passive quota isolation, reset-due READY promotion, smart next selector, and zero-secret JSON', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-acct-quota-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  try {
    const keyring = createMemoryKeyring();
    const now = Date.parse('2026-11-27T10:00:00Z');

    const tokA = makeFakeToken({ email: 'alice@example.com', sub: 'sub-a', access: 'secret-a', refresh: 'ref-a' });
    const tokB = makeFakeToken({ email: 'bob@example.com', sub: 'sub-b', access: 'secret-b', refresh: 'ref-b' });
    const tokC = makeFakeToken({ email: 'carol@example.com', sub: 'sub-c', access: 'secret-c', refresh: 'ref-c' });

    writeActiveAgyCredential(tokA, { home, keyring });
    const a = saveCurrentAccount({ alias: 'work', baseDir, home, keyring, now: now - 30_000 }).account;
    writeActiveAgyCredential(tokB, { home, keyring });
    const b = saveCurrentAccount({ alias: 'alt1', baseDir, home, keyring, now: now - 20_000 }).account;
    writeActiveAgyCredential(tokC, { home, keyring });
    const c = saveCurrentAccount({ alias: 'alt2', baseDir, home, keyring, now: now - 10_000 }).account;

    // Populate passive quota cache for all 3 accounts without clobbering each other.
    syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T12:30:00Z' },
        'gemini-weekly': { remaining_fraction: 0.7, reset_time: '2026-12-03T10:00:00Z' },
        '3p-5h': { remaining_fraction: 0.12, reset_time: '2026-11-27T13:00:00Z' },
        '3p-weekly': { remaining_fraction: 0.5, reset_time: '2026-12-03T10:00:00Z' },
      },
      { baseDir, now: now - 5_000, accountKey: hashAccountIdentifier('alice@example.com') },
    );

    // Account B's 5h hit 0% earlier, but reset_time (09:30Z) has PASSED and weekly is 80% -> READY (100% reset due)!
    syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T09:30:00Z' },
        'gemini-weekly': { remaining_fraction: 0.8, reset_time: '2026-12-03T10:00:00Z' },
        '3p-5h': { remaining_fraction: 0.9, reset_time: '2026-11-27T14:00:00Z' },
        '3p-weekly': { remaining_fraction: 0.95, reset_time: '2026-12-03T10:00:00Z' },
      },
      { baseDir, now: now - 5_000, accountKey: hashAccountIdentifier('bob@example.com') },
    );

    // Account C's 5h reset time passed, BUT weekly is 0% (still active until Dec 3) -> stays LIMITED!
    syncSharedQuota(
      {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T09:00:00Z' },
        'gemini-weekly': { remaining_fraction: 0, reset_time: '2026-12-03T10:00:00Z' },
        '3p-5h': { remaining_fraction: 0.45, reset_time: '2026-11-27T14:00:00Z' },
        '3p-weekly': { remaining_fraction: 0.4, reset_time: '2026-12-03T10:00:00Z' },
      },
      { baseDir, now: now - 5_000, accountKey: hashAccountIdentifier('carol@example.com') },
    );

    const allQuotas = readAllAccountQuotas({ baseDir, now });
    assert.equal(Object.keys(allQuotas).length, 3);

    const rows = listAccountsWithQuota({ baseDir, now });
    const rowA = rows.find((r) => r.id === a.id);
    const rowB = rows.find((r) => r.id === b.id);
    const rowC = rows.find((r) => r.id === c.id);

    assert.equal(rowA.gemini.status, 'LIMITED');
    assert.equal(rowA.gemini.nextResetLabel, '2h30m');
    assert.equal(rowA.claude.status, 'LOW');

    assert.equal(rowB.gemini.status, 'READY');
    assert.equal(rowB.gemini.fiveHourPct, 100);
    assert.equal(rowB.gemini.resetDue, true);

    assert.equal(rowC.gemini.status, 'LIMITED');
    assert.equal(rowC.claude.status, 'READY');

    // Pick next best for Gemini while on work -> alt1 (100% READY).
    const pickGemini = pickNextBestAccount(rows, { currentId: a.id, family: 'gemini' });
    assert.equal(pickGemini.account.alias, 'alt1');
    assert.equal(pickGemini.allLimited, false);

    // Pick next best for Claude while on alt1 -> alt2 (45% READY beats work's 12% LOW).
    const pickClaude = pickNextBestAccount(rows, { currentId: b.id, family: 'claude' });
    assert.equal(pickClaude.account.alias, 'alt2');

    // JSON projection must strictly omit all token fields and raw emails.
    const jsonText = JSON.stringify(rows.map(sanitizeAccountForJson));
    assert.ok(!jsonText.includes('secret-a'));
    assert.ok(!jsonText.includes('ref-a'));
    assert.ok(!jsonText.includes('alice@example.com'));
    assert.ok(jsonText.includes('al***@example.com'));

    // Formatted table renders cleanly in plain mode.
    const table = formatAccountTable(rows, { color: false, now });
    assert.ok(table.includes('work'));
    assert.ok(table.includes('alt1'));
    assert.ok(table.includes('READY'));
    assert.ok(table.includes('LOW'));
    assert.ok(table.includes('↻2h30m'));

    // When all accounts are LIMITED, pickNextBestAccount picks earliest reset and table shows LIMITED.
    const allLimitedRows = [
      {
        ...rowA,
        overallStatus: 'LIMITED',
        gemini: { ...rowA.gemini, status: 'LIMITED', nextResetTs: now + 90 * 60_000, nextResetLabel: '1h30m' },
        claude: { ...rowA.claude, status: 'LIMITED', fiveHourPct: 0, nextResetTs: now + 90 * 60_000, nextResetLabel: '1h30m' },
      },
      {
        ...rowB,
        overallStatus: 'LIMITED',
        gemini: { ...rowB.gemini, status: 'LIMITED', fiveHourPct: 0, nextResetTs: now + 30 * 60_000, nextResetLabel: '30m' },
        claude: { ...rowB.claude, status: 'LIMITED', fiveHourPct: 0, nextResetTs: now + 30 * 60_000, nextResetLabel: '30m' },
      },
    ];
    const soonest = pickNextBestAccount(allLimitedRows, { currentId: null, family: 'auto' });
    assert.equal(soonest.allLimited, true);
    assert.equal(soonest.account.alias, 'alt1');
    assert.ok(formatAccountTable(allLimitedRows, { color: false, now }).includes('LIMITED'));

    // Direct helper sanity checks.
    assert.equal(maskEmail('a@b.io'), '***@b.io');
    assert.equal(maskEmail('ab@b.io'), 'a***@b.io');
    assert.equal(parseAgyTokenPayload(tokA).hasRefreshToken, true);
    assert.equal(evaluateFamilyQuota(null, 'gemini-5h', 'gemini-weekly', now).status, 'UNKNOWN');

    // Statusline SWAP hint triggers when active account is LIMITED on active model family and hides when READY.
    switchToAccount('work', { baseDir, home, keyring, now });
    const limitedPayload = {
      model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
      terminal_width: 130,
      quota: {
        'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-27T12:30:00Z' },
        'gemini-weekly': { remaining_fraction: 0.7, reset_time: '2026-12-03T10:00:00Z' },
      },
    };
    const hint = computeSwapHint({ payload: limitedPayload, activeAccountId: a.id, baseDir, now });
    assert.equal(hint?.alias, 'alt1');
    assert.equal(hint?.family, 'gemini');
    const renderedWithHint = renderStatusline(limitedPayload, { color: false, now, swapHint: hint });
    assert.ok(renderedWithHint.includes('SWAP→alt1'));

    const healthyPayload = {
      ...limitedPayload,
      quota: { 'gemini-5h': { remaining_fraction: 0.85, reset_time: '2026-11-27T12:30:00Z' } },
    };
    assert.equal(computeSwapHint({ payload: healthyPayload, activeAccountId: a.id, baseDir, now }), null);

    // Pre-launch / post-exit maybeAutoSwitchAccount switches away from LIMITED work -> READY alt1.
    const autoSw = maybeAutoSwitchAccount({ family: 'gemini', baseDir, home, keyring, now });
    assert.equal(autoSw.switched, true);
    assert.equal(autoSw.fromAlias, 'work');
    assert.equal(autoSw.toAlias, 'alt1');
    assert.equal(readActiveAgyCredential({ home, keyring }).raw, tokB);
    // Calling again while on READY alt1 is a clean no-op.
    const noOp = maybeAutoSwitchAccount({ family: 'gemini', baseDir, home, keyring, now });
    assert.equal(noOp.switched, false);
    assert.equal(noOp.reason, 'not-limited');

    // Explicit session accountId overrides global state.activeAccountId in findAutoSwitchCandidate:
    // global active is alt1 (READY), yet checking work (LIMITED) still detects shouldSwitch -> alt1!
    const sessionCandidate = findAutoSwitchCandidate({ family: 'gemini', accountId: a.id, baseDir, now });
    assert.equal(sessionCandidate.shouldSwitch, true);
    assert.equal(sessionCandidate.fromAlias, 'work');
    assert.equal(sessionCandidate.toAlias, 'alt1');
    // Conversely, checking READY alt1 when work is global active does NOT false-trigger!
    switchToAccount('work', { baseDir, home, keyring, now });
    const healthyTab = findAutoSwitchCandidate({ family: 'gemini', accountId: b.id, baseDir, now });
    assert.equal(healthyTab.shouldSwitch, false);
    assert.equal(healthyTab.reason, 'not-limited');

    // Config toggles swapHint, autoSwitchOnLimit, and autoHandoff cleanly.
    const cfgPath = join(baseDir, 'config.json');
    applyConfigCommand(['set', 'swapHint', 'off', 'autoSwitchOnLimit', 'on', 'autoHandoff', 'on'], cfgPath);
    const loadedCfg = loadConfig(cfgPath);
    assert.equal(loadedCfg.swapHint, false);
    assert.equal(loadedCfg.autoSwitchOnLimit, true);
    assert.equal(loadedCfg.autoHandoff, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('account priority weights prioritize higher-weight READY accounts, exclude weight=0 from auto-pick, and persist across backup/restore', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-weight-'));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  const home2 = mkdtempSync(join(tmpdir(), 'agy-bar-weight2-'));
  const baseDir2 = join(home2, '.gemini', 'config', 'agy-bar');
  try {
    const keyring = createMemoryKeyring();
    const now = Date.parse('2026-11-27T22:00:00Z');

    const tokHigh = makeFakeToken({ email: 'high@example.com', sub: 'sub-h', access: 'acc-h', refresh: 'ref-h' });
    const tokFullLow = makeFakeToken({ email: 'low@example.com', sub: 'sub-l', access: 'acc-l', refresh: 'ref-l' });
    const tokManual = makeFakeToken({ email: 'free@example.com', sub: 'sub-f', access: 'acc-f', refresh: 'ref-f' });
    const tokCur = makeFakeToken({ email: 'cur@example.com', sub: 'sub-c', access: 'acc-c', refresh: 'ref-c' });

    writeActiveAgyCredential(tokHigh, { home, keyring });
    const aHigh = saveCurrentAccount({ alias: 'vip', weight: 90, baseDir, home, keyring, now }).account;
    assert.equal(aHigh.weight, 90);

    writeActiveAgyCredential(tokFullLow, { home, keyring });
    const aLow = saveCurrentAccount({ alias: 'secondary', baseDir, home, keyring, now }).account;
    assert.equal(aLow.weight, 50);

    writeActiveAgyCredential(tokManual, { home, keyring });
    saveCurrentAccount({ alias: 'free-only', baseDir, home, keyring, now });
    const wtRes = setAccountWeight('free-only', 0, { baseDir, now });
    assert.equal(wtRes.oldWeight, 50);
    assert.equal(wtRes.newWeight, 0);

    writeActiveAgyCredential(tokCur, { home, keyring });
    const aCur = saveCurrentAccount({ alias: 'current', weight: 70, baseDir, home, keyring, now }).account;

    // Invalid weights are rejected cleanly.
    assert.throws(() => setAccountWeight('vip', 101, { baseDir }), /Invalid weight/);
    assert.throws(() => setAccountWeight('vip', -1, { baseDir }), /Invalid weight/);
    assert.throws(() => setAccountWeight('vip', 12.5, { baseDir }), /Invalid weight/);

    // current is LIMITED (0%); vip (weight 90) has 55% READY; secondary (weight 50) has 100% READY;
    // free-only (weight 0) has 100% READY but must NEVER be auto-picked!
    syncSharedQuota(
      { 'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-28T01:00:00Z' } },
      { baseDir, now, accountKey: hashAccountIdentifier('cur@example.com') },
    );
    syncSharedQuota(
      { 'gemini-5h': { remaining_fraction: 0.55, reset_time: '2026-11-28T01:00:00Z' } },
      { baseDir, now, accountKey: hashAccountIdentifier('high@example.com') },
    );
    syncSharedQuota(
      { 'gemini-5h': { remaining_fraction: 1.0, reset_time: '2026-11-28T01:00:00Z' } },
      { baseDir, now, accountKey: hashAccountIdentifier('low@example.com') },
    );
    syncSharedQuota(
      { 'gemini-5h': { remaining_fraction: 1.0, reset_time: '2026-11-28T01:00:00Z' } },
      { baseDir, now, accountKey: hashAccountIdentifier('free@example.com') },
    );

    const rows = listAccountsWithQuota({ baseDir, now });
    // Table is sorted by weight desc: vip (90) -> current (70) -> secondary (50) -> free-only (0).
    assert.deepEqual(
      rows.map((r) => r.alias),
      ['vip', 'current', 'secondary', 'free-only'],
    );
    const table = formatAccountTable(rows, { color: false, now });
    assert.ok(table.includes('Wt'));
    assert.ok(table.includes('90'));
    assert.ok(table.includes('off'));

    // Even though secondary has 100% vs vip's 55%, both are READY so higher weight (vip=90) wins!
    const picked = pickNextBestAccount(rows, { currentId: aCur.id, family: 'gemini' });
    assert.equal(picked.account.alias, 'vip');

    // Statusline SWAP hint and maybeAutoSwitchAccount both respect higher weight!
    const hint = computeSwapHint({
      payload: {
        model: { id: 'gemini-4-neon' },
        quota: { 'gemini-5h': { remaining_fraction: 0, reset_time: '2026-11-28T01:00:00Z' } },
      },
      activeAccountId: aCur.id,
      baseDir,
      now,
    });
    assert.equal(hint?.alias, 'vip');

    const sw = maybeAutoSwitchAccount({ family: 'gemini', baseDir, home, keyring, now });
    assert.equal(sw.switched, true);
    assert.equal(sw.toAlias, 'vip');

    // If all remaining accounts have weight 0, pickNextBestAccount returns null instead of picking manual-only account.
    setAccountWeight('vip', 0, { baseDir, now });
    setAccountWeight('secondary', 0, { baseDir, now });
    const onlyManualRows = listAccountsWithQuota({ baseDir, now });
    assert.equal(pickNextBestAccount(onlyManualRows, { currentId: aCur.id, family: 'gemini' }), null);

    // Weights persist across encrypted backup & restore.
    setAccountWeight('vip', 95, { baseDir, now });
    const env = exportEncryptedBackup({ passphrase: 'test-pass', baseDir, keyring, now });
    const keyring2 = createMemoryKeyring();
    importEncryptedBackup(env, { passphrase: 'test-pass', baseDir: baseDir2, keyring: keyring2, now });
    const restoredRows = listAccountsWithQuota({ baseDir: baseDir2, now });
    assert.equal(restoredRows.find((r) => r.alias === 'vip')?.weight, 95);
    assert.equal(restoredRows.find((r) => r.alias === 'free-only')?.weight, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(home2, { recursive: true, force: true });
  }
});
