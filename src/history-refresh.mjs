import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOrRefreshUsageSummary } from './history-scan.mjs';

const workerPath = fileURLToPath(import.meta.url);
const RETRY_MS = 20_000;

// The statusline uses a nonblocking lock. SQLite releases it even if a worker exits mid-scan.
async function withRefreshLock(baseDir, run, busyTimeoutMs = 0) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    mkdirSync(baseDir, { recursive: true });
    db = new DatabaseSync(join(baseDir, 'history-refresh.sqlite'));
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN IMMEDIATE`);
    await run(db);
    db.exec('COMMIT');
    return true;
  } catch (err) {
    // SQLITE_BUSY / SQLITE_LOCKED mean another terminal is already handling it.
    const code = err?.errcode & 0xff;
    return code === 5 || code === 6;
  } finally {
    db?.close();
  }
}

export async function requestHistoryRefresh({ home, baseDir, now, spawnFn = spawn }) {
  let launch = false;
  const available = await withRefreshLock(baseDir, (db) => {
    db.exec('CREATE TABLE IF NOT EXISTS attempt (id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL)');
    const last = db.prepare('SELECT at_ms FROM attempt WHERE id = 1').get()?.at_ms;
    if (last != null && now >= last && now - last < RETRY_MS) return;
    db.prepare('INSERT OR REPLACE INTO attempt VALUES (1, ?)').run(now);
    launch = true;
  });
  if (!available || !launch) return available;

  try {
    const child = spawnFn(process.execPath, [workerPath, '--refresh', home, baseDir], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.once('error', () => {}); // An unavailable worker can be retried after the cooldown.
    child.unref();
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] === workerPath && process.argv[2] === '--refresh') {
  const [, , , home, baseDir] = process.argv;
  // Allow a concurrent foreground scheduler to finish its short transaction before scanning.
  const ok = await withRefreshLock(baseDir, () => getOrRefreshUsageSummary({ home, baseDir, maxAgeMs: 0 }), 1000);
  if (!ok) process.exitCode = 1;
}
