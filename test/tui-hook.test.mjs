import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  agyHooksPath,
  buildTuiHookCommand,
  buildZeroTokenHookResponse,
  formatForTuiErrorChannel,
  handlePreInvocationPayload,
  inspectTuiHook,
  installTuiHook,
  isManagedTuiHookCommand,
  parseInlineHookCommand,
  preserveLeadingIndent,
  runTuiHook,
  setTuiHookEnabled,
  TUI_HOOK_NAME,
  uninstallTuiHook,
} from '../src/tui-hook.mjs';
import { configDir } from '../src/config.mjs';
import { ledgerPath } from '../src/telemetry.mjs';

test('parseInlineHookCommand matches structured read-only commands and passes natural language through', () => {
  assert.deepEqual(parseInlineHookCommand('/stats'), {
    kind: 'stats',
    period: '7d',
    source: 'all',
    palette: 'purple',
    model: null,
    width: null,
    noCache: false,
    plain: false,
    json: false,
  });

  assert.deepEqual(parseInlineHookCommand('  /STATS today --palette green --source cli --model neon --52w --no-cache '), {
    kind: 'stats',
    period: 'today',
    source: 'cli',
    palette: 'green',
    model: 'neon',
    width: 120,
    noCache: true,
    plain: false,
    json: false,
  });

  assert.deepEqual(parseInlineHookCommand('/agy-bar stats 30d --plain --width 96'), {
    kind: 'stats',
    period: '30d',
    source: 'all',
    palette: 'purple',
    model: null,
    width: 96,
    noCache: false,
    plain: true,
    json: false,
  });

  assert.equal(parseInlineHookCommand('!stats all --json')?.period, 'all');
  assert.equal(parseInlineHookCommand('!stats all --json')?.json, true);

  assert.deepEqual(parseInlineHookCommand('/agy-bar accounts'), { kind: 'accounts', plain: false, json: false, width: null });
  assert.deepEqual(parseInlineHookCommand('/agy-bar account ls --plain'), { kind: 'accounts', plain: true, json: false, width: null });
  assert.deepEqual(parseInlineHookCommand('/agy-bar account'), { kind: 'accounts', plain: false, json: false, width: null });
  assert.deepEqual(parseInlineHookCommand('!accounts --json'), { kind: 'accounts', plain: false, json: true, width: null });
  assert.deepEqual(parseInlineHookCommand('/agy-bar monitor --once'), { kind: 'monitor', plain: false, json: false, width: null });
  assert.deepEqual(parseInlineHookCommand('!doctor'), { kind: 'doctor', plain: false, json: false, width: null });

  assert.deepEqual(parseInlineHookCommand('/swap'), {
    kind: 'swap',
    target: 'next',
    family: null,
    noHandoff: false,
    plain: false,
    json: false,
  });
  assert.deepEqual(parseInlineHookCommand('/swap alt1 --family claude --no-handoff'), {
    kind: 'swap',
    target: 'alt1',
    family: 'claude',
    noHandoff: true,
    plain: false,
    json: false,
  });
  assert.equal(parseInlineHookCommand('/agy-bar switch next')?.kind, 'swap');
  assert.equal(parseInlineHookCommand('!swap')?.kind, 'swap');
  assert.equal(parseInlineHookCommand('/swap ls')?.kind, 'accounts');
  assert.equal(parseInlineHookCommand('/swap ?')?.kind, 'accounts');
  assert.equal(parseInlineHookCommand('/swap 2')?.target, '2');
  assert.equal(parseInlineHookCommand('/swap #2')?.target, '#2');
  assert.equal(parseInlineHookCommand('/swap ls extra words'), null);

  assert.deepEqual(parseInlineHookCommand('/swap refresh'), {
    kind: 'refresh',
    targets: [],
    noProxy: false,
    plain: false,
    json: false,
  });
  assert.deepEqual(parseInlineHookCommand('/swap refresh 1 cl --no-proxy'), {
    kind: 'refresh',
    targets: ['1', 'cl'],
    noProxy: true,
    plain: false,
    json: false,
  });
  assert.deepEqual(parseInlineHookCommand('/swap weight 1 90 alt1 0'), {
    kind: 'weight',
    pairs: [
      { target: '1', weight: 90 },
      { target: 'alt1', weight: 0 },
    ],
    plain: false,
    json: false,
  });
  assert.equal(parseInlineHookCommand('/agy-bar refresh')?.kind, 'refresh');
  assert.equal(parseInlineHookCommand('/agy-bar account refresh')?.kind, 'refresh');
  assert.equal(parseInlineHookCommand('/agy-bar account weight 2 75')?.kind, 'weight');
  assert.equal(parseInlineHookCommand('/swap refresh 为什么失败了'), null);
  assert.equal(parseInlineHookCommand('/swap weight 1 150'), null);
  assert.equal(parseInlineHookCommand('/swap weight 怎么设置最合适'), null);

  // Natural language, sensitive write actions, unknown flags, and multi-line inputs must NOT be intercepted.
  assert.equal(parseInlineHookCommand('/swap which account has the most quota?'), null);
  assert.equal(parseInlineHookCommand('/swap 哪个号额度还有剩'), null);
  assert.equal(parseInlineHookCommand('/stats why did cost spike today?'), null);
  assert.equal(parseInlineHookCommand('/stats 帮我分析下今天消耗'), null);
  assert.equal(parseInlineHookCommand('/agy-bar 帮我切换成 nord 主题'), null);
  assert.equal(parseInlineHookCommand('/agy-bar account add'), null);
  assert.equal(parseInlineHookCommand('/agy-bar account save main'), null);
  assert.equal(parseInlineHookCommand('/stats --unknown-flag'), null);
  assert.equal(parseInlineHookCommand('/stats 99d'), null);
  assert.equal(parseInlineHookCommand('/stats\nnext line'), null);
  assert.equal(parseInlineHookCommand('hello world'), null);
  assert.equal(parseInlineHookCommand(''), null);
});

test('preserveLeadingIndent and formatForTuiErrorChannel keep heatmap alignment and clear error red color', () => {
  assert.equal(preserveLeadingIndent('     Apr May'), '\u00A0\u00A0\u00A0\u00A0\u00A0Apr May');
  assert.equal(
    preserveLeadingIndent('\x1b[38;2;120;130;140m   \x1b[0m  \x1b[38;2;168;125;245m■\x1b[0m'),
    '\x1b[38;2;120;130;140m\u00A0\u00A0\u00A0\x1b[0m\u00A0\u00A0\x1b[38;2;168;125;245m■\x1b[0m',
  );
  assert.equal(preserveLeadingIndent('Mon  ■'), 'Mon  ■');
  assert.equal(preserveLeadingIndent(''), '');

  const colored = formatForTuiErrorChannel('Header\n\n     Row', { color: true });
  assert.equal(colored, '\x1b[0mHeader\x1b[0m\n\n\x1b[0m\u00A0\u00A0\u00A0\u00A0\u00A0Row\x1b[0m');

  const plain = formatForTuiErrorChannel('Header\n     Row', { color: false });
  assert.equal(plain, 'Header\n\u00A0\u00A0\u00A0\u00A0\u00A0Row');

  const resp = buildZeroTokenHookResponse('Hi', { color: true });
  assert.equal(resp.terminationBehavior, 'terminate');
  assert.equal(resp.injectSteps.length, 1);
  assert.equal(resp.injectSteps[0].errorMessage.userMessage, '\x1b[0mHi\x1b[0m');
});

test('buildTuiHookCommand and isManagedTuiHookCommand handle POSIX and Windows base64 commands', () => {
  const posixCmd = buildTuiHookCommand('/usr/local/bin/node', "/Users/xy's/.gemini/config/agy-bar/app/src/tui-hook.mjs", 'darwin');
  assert.equal(posixCmd, `'/usr/local/bin/node' '/Users/xy'\\''s/.gemini/config/agy-bar/app/src/tui-hook.mjs'`);
  assert.equal(isManagedTuiHookCommand(posixCmd), true);

  const winCmd = buildTuiHookCommand(
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Users\\xy\\.gemini\\config\\agy-bar\\app\\src\\tui-hook.mjs',
    'win32',
  );
  assert.match(
    winCmd,
    /^node -e import\(Buffer\.from\('[A-Za-z0-9+/=]+','base64'\)\.toString\(\)\)\.then\(function\(m\)\{m\.runTuiHook\(\)\}\)$/,
  );
  assert.equal(isManagedTuiHookCommand(winCmd), true);
  assert.equal(isManagedTuiHookCommand('./scripts/my-linter.sh'), false);
});

test('installTuiHook, setTuiHookEnabled, inspectTuiHook, and uninstallTuiHook preserve unrelated hooks cleanly', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-bar-tui-hook-'));
  try {
    const hooksFile = agyHooksPath(fakeHome);
    mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(
      hooksFile,
      JSON.stringify(
        {
          'user-linter': {
            PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const installed = installTuiHook({
      home: fakeHome,
      executable: '/usr/local/bin/node',
      platform: 'darwin',
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.updated, false);
    assert.equal(installed.enabled, true);

    const dataAfterInstall = JSON.parse(readFileSync(hooksFile, 'utf8'));
    assert.ok(dataAfterInstall['user-linter']);
    assert.ok(dataAfterInstall[TUI_HOOK_NAME]);
    assert.equal(dataAfterInstall[TUI_HOOK_NAME].PreInvocation[0].type, 'command');

    // Disable hook and verify an upgrade install preserves enabled=false.
    const disabled = setTuiHookEnabled({ home: fakeHome, enabled: false });
    assert.equal(disabled.changed, true);
    assert.equal(disabled.enabled, false);
    assert.equal(inspectTuiHook({ home: fakeHome }).enabled, false);
    assert.equal(inspectTuiHook({ home: fakeHome }).installed, true);

    const upgraded = installTuiHook({
      home: fakeHome,
      executable: '/opt/homebrew/bin/node',
      platform: 'darwin',
    });
    assert.equal(upgraded.updated, true);
    assert.equal(upgraded.enabled, false);

    // Explicit re-enable turns it back on.
    const reenabled = setTuiHookEnabled({ home: fakeHome, enabled: true });
    assert.equal(reenabled.enabled, true);
    assert.equal(inspectTuiHook({ home: fakeHome }).enabled, true);

    // Uninstall removes only agy-bar-tui and preserves user-linter.
    const removed = uninstallTuiHook({ home: fakeHome });
    assert.equal(removed.removed, true);
    assert.equal(removed.deletedFile, false);
    const dataAfterUninstall = JSON.parse(readFileSync(hooksFile, 'utf8'));
    assert.ok(dataAfterUninstall['user-linter']);
    assert.equal(dataAfterUninstall[TUI_HOOK_NAME], undefined);

    // When hooks.json only contains agy-bar-tui, uninstall deletes the empty file.
    rmSync(hooksFile, { force: true });
    installTuiHook({ home: fakeHome, executable: '/usr/local/bin/node', platform: 'linux' });
    const removedEmpty = uninstallTuiHook({ home: fakeHome });
    assert.equal(removedEmpty.removed, true);
    assert.equal(removedEmpty.deletedFile, true);
    assert.equal(existsSync(hooksFile), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('installTuiHook skips gracefully on malformed hooks.json or unrelated agy-bar-tui entry', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-bar-tui-hook-guard-'));
  try {
    const hooksFile = agyHooksPath(fakeHome);
    mkdirSync(join(fakeHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(hooksFile, '{ invalid json', 'utf8');

    const malformed = installTuiHook({ home: fakeHome, executable: '/usr/local/bin/node', platform: 'darwin' });
    assert.equal(malformed.installed, false);
    assert.match(malformed.warning, /could not be parsed/);
    assert.equal(readFileSync(hooksFile, 'utf8'), '{ invalid json');

    writeFileSync(
      hooksFile,
      JSON.stringify({
        [TUI_HOOK_NAME]: {
          PreInvocation: [{ type: 'command', command: './custom-user-hook.sh' }],
        },
      }),
      'utf8',
    );
    const conflict = installTuiHook({ home: fakeHome, executable: '/usr/local/bin/node', platform: 'darwin' });
    assert.equal(conflict.installed, false);
    assert.match(conflict.warning, /unrelated/);
    assert.equal(uninstallTuiHook({ home: fakeHome }).removed, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('handlePreInvocationPayload and runTuiHook render /stats with 0 tokens and fail open on non-matching/invalid inputs', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-bar-tui-run-'));
  try {
    const base = configDir(fakeHome);
    mkdirSync(base, { recursive: true });
    const now = Date.now();
    writeFileSync(
      ledgerPath(base),
      JSON.stringify({
        ts: now - 60_000,
        session: 'sess-1',
        model: 'Gemini 4 Neon',
        input: 12000,
        output: 3400,
        cacheRead: 88000,
        cacheWrite: 0,
        thinking: 500,
        ttftMs: 1200,
        tokPerSec: 85.5,
      }) + '\n',
      'utf8',
    );

    // invocationNum > 0 must pass through untouched.
    assert.deepEqual(
      await handlePreInvocationPayload({ invocationNum: 1, lastUserInput: '/stats' }, { home: fakeHome }),
      {},
    );

    // Normal user prompt must pass through untouched.
    assert.deepEqual(
      await handlePreInvocationPayload({ invocationNum: 0, lastUserInput: 'Fix the failing test' }, { home: fakeHome }),
      {},
    );

    // Bare /stats returns truecolor dashboard with terminationBehavior=terminate even when TERM=dumb.
    const res = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/stats today --source ledger' },
      { home: fakeHome, env: { TERM: 'dumb' } },
    );
    assert.equal(res.terminationBehavior, 'terminate');
    const msg = res.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(msg.includes('agy-bar token stats (today · source=ledger)'));
    assert.ok(msg.includes('(0 tokens)'));
    assert.ok(msg.includes('\x1b[38;2;'), 'expected truecolor ANSI even when hook inherits TERM=dumb');
    assert.ok(msg.includes('\u00A0\u00A0\u00A0'), 'expected non-breaking leading indent on heatmap lines');

    // --plain disables ANSI codes cleanly.
    const plainRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/stats --source ledger --plain' },
      { home: fakeHome, env: {} },
    );
    const plainMsg = plainRes.injectSteps?.[0]?.errorMessage?.userMessage || '';
    assert.ok(!plainMsg.includes('\x1b['), 'expected zero ANSI codes with --plain');
    assert.ok(plainMsg.includes('Gemini 4 Neon'));

    // /agy-bar accounts, /agy-bar monitor, and /agy-bar doctor work locally.
    const acctRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/agy-bar accounts --plain' },
      { home: fakeHome, env: {} },
    );
    assert.equal(acctRes.terminationBehavior, 'terminate');
    assert.ok(acctRes.injectSteps[0].errorMessage.userMessage.includes('agy-bar accounts'));

    const monRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/agy-bar monitor --plain' },
      { home: fakeHome, env: {} },
    );
    assert.equal(monRes.terminationBehavior, 'terminate');
    assert.ok(monRes.injectSteps[0].errorMessage.userMessage.includes('agy-bar monitor'));
    assert.ok(!monRes.injectSteps[0].errorMessage.userMessage.includes('Ctrl+C to quit'));

    // runTuiHook reads stdin and fails open to {} on invalid JSON.
    let badOut = '';
    await runTuiHook({
      stdin: Readable.from(['{not valid json']),
      stdout: { write(chunk) { badOut += chunk; } },
      home: fakeHome,
    });
    assert.equal(badOut, '{}');

    let okOut = '';
    await runTuiHook({
      stdin: Readable.from([JSON.stringify({ invocationNum: 0, lastUserInput: '/stats --source ledger --json' })]),
      stdout: { write(chunk) { okOut += chunk; } },
      home: fakeHome,
    });
    const parsedOut = JSON.parse(okOut);
    assert.equal(parsedOut.terminationBehavior, 'terminate');
    const embeddedReport = JSON.parse(parsedOut.injectSteps[0].errorMessage.userMessage);
    assert.equal(embeddedReport.turns, 1);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('handlePreInvocationPayload executes zero-token /swap and stages exact-session pending handoff', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-bar-tui-swap-'));
  const baseDir = configDir(fakeHome);
  const store = new Map();
  const memKeyring = {
    name: 'memory-keyring',
    isAvailable: () => true,
    get: (s, a) => store.get(`${s}::${a}`) ?? null,
    set: (s, a, v) => store.set(`${s}::${a}`, v),
    delete: (s, a) => store.delete(`${s}::${a}`),
  };

  try {
    const { saveCurrentAccount } = await import('../src/account-store.mjs');
    const { writeActiveAgyCredential } = await import('../src/keyring.mjs');
    const { readPendingHandoff } = await import('../src/handoff.mjs');
    const { syncSharedQuota } = await import('../src/quota-sync.mjs');

    const makeJwt = (email, sub) =>
      `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ email, sub })).toString('base64url')}.x`;

    const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();
    const futureReset = new Date(Date.now() + 3 * 3_600_000).toISOString();

    const rawA = JSON.stringify({
      token: { access_token: 'ya29.a', refresh_token: '1//a', expiry: futureExpiry },
      id_token: makeJwt('a@example.com', 'sub-a'),
    });
    const rawB = JSON.stringify({
      token: { access_token: 'ya29.b', refresh_token: '1//b', expiry: futureExpiry },
      id_token: makeJwt('b@example.com', 'sub-b'),
    });

    writeActiveAgyCredential(rawA, { home: fakeHome, keyring: memKeyring });
    const aSlot = saveCurrentAccount({ alias: 'acctA', weight: 80, baseDir, home: fakeHome, keyring: memKeyring }).account;
    writeActiveAgyCredential(rawB, { home: fakeHome, keyring: memKeyring });
    const bSlot = saveCurrentAccount({ alias: 'acctB', weight: 80, baseDir, home: fakeHome, keyring: memKeyring }).account;
    // Switch back to acctA as active.
    const { switchToAccount } = await import('../src/account-store.mjs');
    switchToAccount('acctA', { baseDir, home: fakeHome, keyring: memKeyring });
    syncSharedQuota({ 'gemini-5h': { remaining_fraction: 0 } }, { baseDir, accountKey: aSlot.quotaKey });
    syncSharedQuota({ 'gemini-5h': { remaining_fraction: 0.95 } }, { baseDir, accountKey: bSlot.quotaKey });

    const swapRes = await handlePreInvocationPayload(
      {
        invocationNum: 0,
        lastUserInput: '/swap',
        conversationId: 'conv-exact-999',
        cwd: '/tmp/my-repo',
        modelName: 'gemini-4-neon',
      },
      { home: fakeHome, env: { AGY_BAR_PROXY_WRAPPER: '1' }, keyring: memKeyring },
    );
    assert.equal(swapRes.terminationBehavior, 'terminate');
    const msg = swapRes.injectSteps[0].errorMessage.userMessage;
    assert.ok(msg.includes('acctA -> acctB'));
    assert.ok(msg.includes('(0 tokens)'));
    assert.ok(msg.includes('/exit'));
    assert.ok(msg.includes('Specific account:'));

    const pending = readPendingHandoff({ baseDir, cwd: '/tmp/my-repo' });
    assert.equal(pending?.conversationId, 'conv-exact-999');
    assert.equal(pending?.fromAlias, 'acctA');
    assert.equal(pending?.toAlias, 'acctB');

    // Ambiguous prefix lists matching accounts with numbers; numeric index "#1" / "1" switches directly!
    const ambRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap acct --plain' },
      { home: fakeHome, env: {}, keyring: memKeyring },
    );
    assert.ok(ambRes.injectSteps[0].errorMessage.userMessage.includes('Ambiguous account prefix'));
    assert.ok(ambRes.injectSteps[0].errorMessage.userMessage.includes('[1]'));

    const numRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap 1 --plain --no-handoff' },
      { home: fakeHome, env: {}, keyring: memKeyring },
    );
    assert.ok(numRes.injectSteps[0].errorMessage.userMessage.includes('Switched account:'));

    const lsRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap ls --plain' },
      { home: fakeHome, env: {}, keyring: memKeyring },
    );
    assert.ok(lsRes.injectSteps[0].errorMessage.userMessage.includes('agy-bar accounts'));
    assert.ok(lsRes.injectSteps[0].errorMessage.userMessage.includes('acctA'));

    // /swap weight updates priority weights by index or alias with 0 tokens.
    const wtRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap weight 1 95 2 0 --plain' },
      { home: fakeHome, env: {}, keyring: memKeyring },
    );
    const wtMsg = wtRes.injectSteps[0].errorMessage.userMessage;
    assert.ok(wtMsg.includes('Updated account priority weights (0 tokens)'));
    assert.ok(wtMsg.includes('-> 95'));
    assert.ok(wtMsg.includes('-> 0 (manual only)'));

    // /swap refresh runs live quota refresh via injected httpFn with 0 tokens.
    const mockHttp = async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { status: 200, json: { cloudaicompanionProject: 'proj-swap', paidTier: { id: 'g1-ultra-tier' } } };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          status: 200,
          json: {
            groups: [
              {
                buckets: [
                  { bucketId: 'gemini-5h', remainingFraction: 0.77, resetTime: futureReset },
                  { bucketId: '3p-5h', remainingFraction: 0.88, resetTime: futureReset },
                ],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const refRes = await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap refresh 1 --no-proxy --plain' },
      { home: fakeHome, env: {}, keyring: memKeyring, httpFn: mockHttp },
    );
    const refMsg = refRes.injectSteps[0].errorMessage.userMessage;
    assert.ok(refMsg.includes('Refreshed 1 account(s) (0 tokens)'));
    assert.ok(refMsg.includes('77%'));
    assert.ok(refMsg.includes('88%'));

    // Multi-tab `/swap` (next) excludes THIS session's own accountId (not global state.activeAccountId)
    // and stages a wrapper-PID-isolated pending handoff file!
    const { mkdirSync: mkDir, writeFileSync: writeFile } = await import('node:fs');
    const sessDir = join(baseDir, 'sessions');
    mkDir(sessDir, { recursive: true });
    // Tab 1 is running acctA, while Tab 2 switched global state.activeAccountId -> acctB!
    switchToAccount('acctB', { baseDir, home: fakeHome, keyring: memKeyring });
    writeFile(
      join(sessDir, 'conv-tab-one.json'),
      JSON.stringify({ sessionId: 'conv-tab-one', accountId: aSlot.id, accountAlias: 'acctA', updatedAt: Date.now() }),
      'utf8',
    );
    // Give both accounts positive weight so acctB is auto-selectable.
    await handlePreInvocationPayload(
      { invocationNum: 0, lastUserInput: '/swap weight acctA 80 acctB 80 --plain' },
      { home: fakeHome, env: {}, keyring: memKeyring },
    );
    const tabOneSwap = await handlePreInvocationPayload(
      {
        invocationNum: 0,
        lastUserInput: '/swap --plain',
        conversationId: 'conv-tab-one',
        cwd: '/tmp/tab-one-repo',
        modelName: 'gemini-4-neon',
      },
      { home: fakeHome, env: { AGY_BAR_PROXY_WRAPPER: '1', AGY_BAR_WRAPPER_PID: '42424' }, keyring: memKeyring },
    );
    const tabOneMsg = tabOneSwap.injectSteps[0].errorMessage.userMessage;
    assert.ok(tabOneMsg.includes('-> acctB') || tabOneMsg.includes('Switched account: acctB'));
    const pidPending = readPendingHandoff({ baseDir, cwd: '/tmp/other-dir', wrapperPid: 42424 });
    assert.equal(pidPending?.conversationId, 'conv-tab-one');
    assert.equal(pidPending?.toAlias, 'acctB');
    // Unrelated wrapper PID in the exact same repo must NOT see Tab 1's pending handoff.
    assert.equal(readPendingHandoff({ baseDir, cwd: '/tmp/tab-one-repo', wrapperPid: 99999 }), null);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
