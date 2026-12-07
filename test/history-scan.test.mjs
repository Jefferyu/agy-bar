import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeUsageSummary,
  getOrRefreshUsageSummary,
  parseStepUsageMetadata,
  readConversationParentMap,
  readUsageSummary,
  resolveModelEnum,
  saveUsageSummary,
  scanCachePath,
  scanConversationHistory,
} from '../src/history-scan.mjs';
import { requestHistoryRefresh } from '../src/history-refresh.mjs';

function encodeVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function pbBytes(field, payload) {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
}

function pbTimestamp(sec, nanos = 0) {
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

test('resolveModelEnum maps known Antigravity model IDs and falls back cleanly', () => {
  assert.equal(resolveModelEnum(1535), 'Gemini 4 Neon');
  assert.equal(resolveModelEnum(1530), 'Gemini 4 Hydrogen');
  assert.equal(resolveModelEnum(1427), 'Gemini 4 Carbon');
  assert.equal(resolveModelEnum(1417), 'Gemini 4 Argon');
  assert.equal(resolveModelEnum(9999), 'Model #9999');
});

test('parseStepUsageMetadata extracts model, token counts, thinking tokens, TTFT, and decode speed', () => {
  const usage = Buffer.concat([
    pbVarint(1, 1535),
    pbVarint(2, 2600),
    pbVarint(3, 1200),
    pbVarint(5, 280000),
    pbVarint(9, 450),
    pbVarint(10, 750),
  ]);
  const meta = Buffer.concat([
    pbBytes(1, pbTimestamp(1795686158, 0)),
    pbBytes(6, pbTimestamp(1795686164, 0)),
    pbBytes(7, pbTimestamp(1795686167, 0)),
    pbBytes(8, pbTimestamp(1795686167, 0)),
    pbBytes(9, usage),
  ]);

  const parsed = parseStepUsageMetadata(meta, { session: 'b9d667f9-6d2b', source: 'cli' });
  assert.ok(parsed);
  assert.equal(parsed.model, 'Gemini 4 Neon');
  assert.equal(parsed.source, 'cli');
  assert.equal(parsed.input, 2600);
  assert.equal(parsed.output, 1200);
  assert.equal(parsed.cacheRead, 280000);
  assert.equal(parsed.thinking, 750);
  assert.equal(parsed.ttftMs, 6000);
  assert.equal(parsed.tokPerSec, 150);
});

test('parseStepUsageMetadata ignores empty or malformed metadata safely', () => {
  assert.equal(parseStepUsageMetadata(null), null);
  assert.equal(parseStepUsageMetadata(Buffer.from([0xff, 0xff])), null);
});

test('getOrRefreshUsageSummary returns cached totals and increments live deltas without rescanning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-usum-'));
  try {
    const now = new Date('2026-11-26T12:00:00Z').getTime();
    const initial = computeUsageSummary(
      [
        { session: 'conv-old', model: 'Gemini 4 Neon', ts: now - 10 * 86_400_000, input: 200_000, output: 20_000, cacheRead: 780_000 },
        { session: 'conv-live-123456', model: 'Gemini 4 Carbon', ts: now - 3 * 86_400_000, input: 100_000, output: 10_000, cacheRead: 900_000 },
        { session: 'conv-live-123456', model: 'Gemini 4 Carbon', ts: now - 1000, input: 50_000, output: 5_000, cacheRead: 450_000 },
      ],
      { now, useLocalSources: false },
    );
    assert.equal(initial.todayTokens, 505_000);
    assert.equal(initial.weekTokens, 1_515_000);
    assert.equal(initial.monthTokens, 2_515_000);
    assert.equal(initial.totalTokens, 2_515_000);
    assert.ok(initial.todayCostUsd > 0.18 && initial.todayCostUsd < 0.21);
    assert.ok(initial.recentSessionCosts['conv-live-123456'] > initial.todayCostUsd);
    saveUsageSummary(initial, { baseDir: dir });

    const bumped = await getOrRefreshUsageSummary({
      baseDir: dir,
      now: now + 5000,
      sessionId: 'conv-live-123456789',
      deltaTokens: 100_000,
      deltaCostUsd: 0.25,
      allowScan: false,
    });
    assert.equal(bumped.todayTokens, 605_000);
    assert.equal(bumped.weekTokens, 1_615_000);
    assert.equal(bumped.monthTokens, 2_615_000);
    assert.equal(bumped.totalTokens, 2_615_000);
    assert.equal(bumped.todayCostUsd, Math.round((initial.todayCostUsd + 0.25) * 10_000) / 10_000);
    assert.equal(
      bumped.sessionCostUsd,
      Math.round((initial.recentSessionCosts['conv-live-123456'] + 0.25) * 10_000) / 10_000,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeUsageSummary rolls up nested subagent costs into parent session without double-counting todayCostUsd', async () => {
  const now = new Date('2026-11-26T12:00:00Z').getTime();
  const entries = [
    { session: 'parent-aaaa-1111', model: 'Gemini 4 Neon', ts: now - 5000, input: 1_000_000, output: 0, cacheRead: 0 }, // $3.00
    { session: 'child-bbbb-22222', model: 'Gemini 4 Neon', ts: now - 4000, input: 500_000, output: 0, cacheRead: 0 }, // $1.50
    { session: 'grand-cccc-33333', model: 'Gemini 4 Neon', ts: now - 3000, input: 200_000, output: 0, cacheRead: 0 }, // $0.60
  ];
  const parentMap = {
    'child-bbbb-22222': 'parent-aaaa-1111',
    'grand-cccc-33333': 'child-bbbb-22222',
  };

  const summary = computeUsageSummary(entries, { now, parentMap, useLocalSources: false });
  // Today total is exact ($3.00 + $1.50 + $0.60 = $5.10), NEVER double-counted.
  assert.equal(summary.todayCostUsd, 5.1);
  // Parent session includes itself + child + grandchild ($5.10).
  assert.equal(summary.recentSessionCosts['parent-aaaa-1111'], 5.1);
  // Middle child includes itself + grandchild ($2.10).
  assert.equal(summary.recentSessionCosts['child-bbbb-22222'], 2.1);
  // Leaf grandchild has only itself ($0.60).
  assert.equal(summary.recentSessionCosts['grand-cccc-33333'], 0.6);

  // Verify active subagents shorten cache TTL from 5m to 20s.
  const dir = mkdtempSync(join(tmpdir(), 'agy-bar-subrefresh-'));
  try {
    saveUsageSummary(summary, { baseDir: dir });
    const refreshed = await getOrRefreshUsageSummary({
      baseDir: dir,
      now: now + 25_000,
      sessionId: 'parent-aaaa-1111',
      hasRunningSubagents: true,
      allowScan: false,
      fallbackEntries: [
        ...entries,
        { session: 'child-bbbb-22222', model: 'Gemini 4 Neon', ts: now + 24_000, input: 500_000, output: 0, cacheRead: 0 },
      ],
      parentMap,
    });
    assert.equal(refreshed.sessionCostUsd, 6.6);
    assert.equal(refreshed.todayCostUsd, 6.6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify readConversationParentMap reads SQLite parent_conversation_id on Node >= 22.13 (no-op on Node 20).
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    DatabaseSync = null;
  }
  if (DatabaseSync) {
    const dbDir = mkdtempSync(join(tmpdir(), 'agy-bar-sumdb-'));
    try {
      const dbPath = join(dbDir, 'conversation_summaries.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL DEFAULT "")');
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('sub-1111-2222-3333', 'root-aaaa-bbbb-cccc');
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('root-aaaa-bbbb-cccc', '');
      db.close();

      const map = await readConversationParentMap({ dbPaths: [dbPath] });
      assert.equal(map.get('sub-1111-2222-33'), 'root-aaaa-bbbb-c');
      assert.equal(map.size, 1);
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  }
});

async function historyFixture(t) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('SQLite unavailable on this Node version');
    return null;
  }
  const home = mkdtempSync(join(tmpdir(), 'agy-bar-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseDir = join(home, '.gemini', 'config', 'agy-bar');
  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const timestamp = pbTimestamp(Math.floor(Date.now() / 1000) - 2);
  const metadata = (input) => Buffer.concat([
    pbBytes(1, timestamp), pbBytes(8, timestamp),
    pbBytes(9, Buffer.concat([pbVarint(1, 1535), pbVarint(2, input)])),
  ]);
  function create(name, input, count = 1) {
    const path = join(convDir, `${name}.db`);
    const db = new DatabaseSync(path);
    try {
      db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB); BEGIN');
      const insert = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      const payload = metadata(input);
      for (let i = 0; i < count; i++) insert.run(payload);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    return path;
  }
  return { options: { home, baseDir }, create, DatabaseSync, metadata };
}

test('a large active WAL conversation yields between batches and cannot starve other DBs', async (t) => {
  const fixture = await historyFixture(t);
  if (!fixture) return;
  const { options, create, DatabaseSync, metadata } = fixture;
  const activePath = create('active', 10, 2048);
  create('old', 100);
  create('middle', 200);
  const writer = new DatabaseSync(activePath);
  let writes = 0;
  let timer;
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const insert = writer.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    const payload = metadata(10);
    function writeAgain() {
      insert.run(payload);
      writes++;
      timer = setImmediate(writeAgain);
    }
    timer = setImmediate(writeAgain);
    const first = await scanConversationHistory(options);
    clearImmediate(timer);
    assert.ok(writes > 0, 'writer ran while scan was still in progress');
    assert.equal(first.incomplete, false);
    assert.deepEqual(new Set(first.entries.map((e) => e.session)), new Set(['active', 'old', 'middle']));
    const refreshed = await scanConversationHistory(options);
    assert.equal(refreshed.entries.length, 2050 + writes);
    assert.equal(refreshed.cachedDbs, 2);
    assert.equal(refreshed.scannedDbs, 1);
    assert.equal((await scanConversationHistory(options)).cachedDbs, 3);
  } finally {
    clearImmediate(timer);
    writer.close();
  }
});

test('a first read under an exclusive lock is retried after unlock and cannot publish an undercount', async (t) => {
  const fixture = await historyFixture(t);
  if (!fixture) return;
  const { options, create, DatabaseSync } = fixture;
  create('known', 300);
  const baseline = await getOrRefreshUsageSummary(options);
  const path = create('locked', 400);
  const writer = new DatabaseSync(path);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    const locked = await scanConversationHistory(options);
    assert.equal(locked.incomplete, true);
    assert.equal(locked.entries.length, 1);
    assert.deepEqual(await getOrRefreshUsageSummary({ ...options, maxAgeMs: 0 }), baseline);
    assert.deepEqual(readUsageSummary(options), baseline);
  } finally {
    writer.close();
  }
  const unlocked = await scanConversationHistory(options);
  assert.equal(unlocked.incomplete, false);
  assert.equal(unlocked.scannedDbs, 1);
  assert.equal(unlocked.cachedDbs, 1);
  assert.equal((await getOrRefreshUsageSummary({ ...options, maxAgeMs: 0 })).totalTokens, 700);
});

test('an uninitialized conversation does not block ready DBs and is picked up when its schema is created', async (t) => {
  const fixture = await historyFixture(t);
  if (!fixture) return;
  const { options, create, DatabaseSync } = fixture;
  create('ready', 150);
  const emptyPath = join(options.home, '.gemini', 'antigravity-cli', 'conversations', 'new.db');
  new DatabaseSync(emptyPath).close();
  assert.equal((await getOrRefreshUsageSummary(options)).totalTokens, 150);
  create('new', 200);
  assert.equal((await getOrRefreshUsageSummary({ ...options, maxAgeMs: 0 })).totalTokens, 350);
});

test('statusline returns immediately and retains the last complete totals while one worker rebuilds the cache', async (t) => {
  const fixture = await historyFixture(t);
  if (!fixture) return;
  const { options, create } = fixture;
  create('a', 100);
  create('b', 200);
  const workers = [];
  const requestRefresh = (args) => requestHistoryRefresh({
    ...args,
    spawnFn: (...spawnArgs) => {
      const worker = spawn(...spawnArgs);
      const exit = once(worker, 'exit');
      workers.push(async () => {
        // The statusline releases this handle. The test needs it referenced until the child exits.
        worker.ref();
        const [code] = await exit;
        assert.equal(code, 0);
      });
      return worker;
    },
  });
  const now = Date.now();
  const tick = (at) => getOrRefreshUsageSummary({ ...options, now: at, requestRefresh });
  const initial = await Promise.all([tick(now), tick(now)]);
  assert.deepEqual(initial, [{ partial: true }, { partial: true }]);
  assert.equal(workers.length, 1);
  await workers[0]();
  const complete = readUsageSummary(options);
  assert.equal(complete.totalTokens, 300);
  assert.deepEqual(await tick(complete.updatedAt + 1), complete);
  assert.equal(workers.length, 1);

  rmSync(scanCachePath(options.baseDir));
  create('c', 400);
  const later = complete.updatedAt + 5 * 60_000 + 1;
  const pending = await tick(later);
  assert.equal(pending.totalTokens, 300);
  assert.equal(pending.partial, undefined);
  assert.equal(workers.length, 2);
  await workers[1]();
  assert.equal(readUsageSummary(options).totalTokens, 700);
});

test('computeUsageSummary uses the local day including its start and excluding the next midnight', () => {
  const now = new Date(2026, 10, 26, 12).getTime();
  const start = new Date(2026, 10, 26).getTime();
  const end = new Date(2026, 10, 27).getTime();
  const entries = [start - 1, start, end - 1, end].map((ts, i) => ({ ts, input: (i + 1) * 100 }));
  const summary = computeUsageSummary(entries, { now, useLocalSources: false });
  assert.equal(summary.todayTokens, 500);
  assert.equal(summary.totalTokens, 1000);
});
