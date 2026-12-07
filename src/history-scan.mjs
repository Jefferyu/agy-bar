import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { configDir } from './config.mjs';
import { writeFileAtomic } from './fs-atomic.mjs';
import { createCostEstimator } from './pricing.mjs';
import { decodePbFields, getDbVersionStamp, parseStepTimingMetadata } from './step-timing.mjs';

const MODEL_ENUM_MAP = Object.freeze({
  1535: 'Gemini 4 Neon',
  1530: 'Gemini 4 Hydrogen',
  1427: 'Gemini 4 Carbon',
  1417: 'Gemini 4 Argon',
  1318: 'Gemini 3.8 Flash',
  1319: 'Gemini 3.8 Flash',
});

const CACHE_SCHEMA_VERSION = 2;
const ROW_BATCH_SIZE = 256;

export function resolveModelEnum(enumId) {
  if (typeof enumId !== 'number' || !Number.isFinite(enumId)) return 'Unknown';
  return MODEL_ENUM_MAP[enumId] || `Model #${enumId}`;
}

// Pure parser: extracts ONLY numeric timestamps and token counts from step_type=15 metadata.
// Never inspects prompt or reply content.
export function parseStepUsageMetadata(metadata, { session = 'unknown', source = 'cli' } = {}) {
  if (!metadata) return null;
  try {
    const f = decodePbFields(metadata);
    if (!Buffer.isBuffer(f[9])) return null;
    const u = decodePbFields(f[9]);

    const input = typeof u[2] === 'number' && u[2] >= 0 ? u[2] : 0;
    const output = typeof u[3] === 'number' && u[3] >= 0 ? u[3] : 0;
    const cacheRead = typeof u[5] === 'number' && u[5] >= 0 ? u[5] : 0;
    const visibleOutput = typeof u[9] === 'number' && u[9] >= 0 ? u[9] : 0;
    const thinking = typeof u[10] === 'number' && u[10] >= 0 ? u[10] : 0;
    if (input + output + cacheRead === 0) return null;

    const timing = parseStepTimingMetadata(metadata);
    const ts = timing?.completedAtMs ?? timing?.createdAtMs ?? null;
    if (!ts || ts <= 0) return null;

    let tokPerSec = null;
    if (timing?.streamMs >= 400) {
      const streamTokens = visibleOutput > 0 ? visibleOutput : output;
      const rate = streamTokens / (timing.streamMs / 1000);
      if (rate > 0 && rate < 600) tokPerSec = Math.round(rate * 10) / 10;
    }
    if (tokPerSec === null && output > 0 && timing?.totalMs >= 200) {
      const rate = output / (timing.totalMs / 1000);
      if (rate > 0 && rate < 600) tokPerSec = Math.round(rate * 10) / 10;
    }

    return {
      ts,
      session: String(session).slice(0, 16),
      source,
      model: resolveModelEnum(u[1]),
      effort: null,
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      thinking,
      ttftMs: timing?.ttftMs ?? null,
      durationMs: timing?.totalMs ?? null,
      tokPerSec,
    };
  } catch {
    return null;
  }
}

export function scanCachePath(baseDir = configDir(homedir())) {
  return join(baseDir, 'scan-cache.json');
}

export function usageSummaryPath(baseDir = configDir(homedir())) {
  return join(baseDir, 'usage-summary.json');
}

function localDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeParentMap(parentMap) {
  const map = new Map();
  if (!parentMap) return map;
  const entries = parentMap instanceof Map ? parentMap.entries() : Object.entries(parentMap);
  for (const [child, parent] of entries) {
    const c = child ? String(child).trim().slice(0, 16) : '';
    const p = parent ? String(parent).trim().slice(0, 16) : '';
    if (c && p && c !== p) map.set(c, p);
  }
  return map;
}

export async function readConversationParentMap({ home = homedir(), dbPaths = null } = {}) {
  const map = new Map();
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return map;
  }

  const targets = dbPaths || [
    join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
    join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
  ];

  for (const dbPath of targets) {
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      // Read ONLY conversation ID parent links (never reads titles, previews, or chat text).
      try {
        const rows = db
          .prepare("SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''")
          .all();
        for (const r of rows) {
          const c = r?.conversation_id ? String(r.conversation_id).trim().slice(0, 16) : '';
          const p = r?.parent_conversation_id ? String(r.parent_conversation_id).trim().slice(0, 16) : '';
          if (c && p && c !== p) map.set(c, p);
        }
      } catch {
        // Ignore if table/column does not exist in this AGY version.
      }
      try {
        const rows = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all();
        for (const r of rows) {
          const c = r?.conversation_id ? String(r.conversation_id).trim().slice(0, 16) : '';
          const p = r?.parent_id ? String(r.parent_id).trim().slice(0, 16) : '';
          if (c && p && c !== p && !map.has(c)) map.set(c, p);
        }
      } catch {
        // Ignore if table does not exist.
      }
    } catch {
      // Skip locked or unreadable summary DBs cleanly.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  return map;
}

export function computeUsageSummary(
  entries,
  {
    now = Date.now(),
    parentMap = null,
    home = homedir(),
    baseDir = configDir(home),
    customPricing = undefined,
    pricingCache = undefined,
    useLocalSources = true,
  } = {},
) {
  const nowDate = new Date(now);
  const todayKey = localDateKey(now);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const tomorrowStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1).getTime();
  const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000;
  const monthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();
  const recentCutoff = now - 48 * 60 * 60 * 1000;
  const parents = normalizeParentMap(parentMap);
  const estimate = createCostEstimator({ home, baseDir, customPricing, pricingCache, useLocalSources });
  const lineageCache = new Map();

  const sessionLineage = (sid) => {
    const cached = lineageCache.get(sid);
    if (cached) return cached;
    const chain = [];
    const seen = new Set();
    let cur = sid;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = parents.get(cur) || null;
    }
    lineageCache.set(sid, chain);
    return chain;
  };

  let todayTokens = 0;
  let weekTokens = 0;
  let monthTokens = 0;
  let totalTokens = 0;
  let todayCostUsd = 0;
  const sessionCosts = new Map();
  const recentSessions = new Set();

  for (const e of entries || []) {
    const tok = (Number(e.input) || 0) + (Number(e.output) || 0) + (Number(e.cacheRead) || 0) + (Number(e.cacheWrite) || 0);
    if (tok <= 0) continue;
    totalTokens += tok;
    const isToday = typeof e.ts === 'number' && e.ts >= todayStart && e.ts < tomorrowStart;
    if (typeof e.ts === 'number') {
      if (isToday) todayTokens += tok;
      if (e.ts >= weekStart) weekTokens += tok;
      if (e.ts >= monthStart) monthTokens += tok;
    }

    const sid = e.session ? String(e.session).slice(0, 16) : null;
    const lineage = sid ? sessionLineage(sid) : [];
    if (lineage.length > 0 && typeof e.ts === 'number' && e.ts >= recentCutoff) {
      for (const id of lineage) recentSessions.add(id);
    }

    const est = estimate(e);
    if (est.priced && est.costUsd > 0) {
      if (isToday) todayCostUsd += est.costUsd;
      for (const id of lineage) {
        sessionCosts.set(id, (sessionCosts.get(id) || 0) + est.costUsd);
      }
    }
  }

  const recentSessionCosts = {};
  for (const sid of recentSessions) {
    const cost = sessionCosts.get(sid);
    if (cost && cost > 0) {
      recentSessionCosts[sid] = Math.round(cost * 10_000) / 10_000;
    }
  }

  return {
    updatedAt: now,
    date: todayKey,
    todayTokens,
    weekTokens,
    monthTokens,
    totalTokens,
    todayCostUsd: Math.round(todayCostUsd * 10_000) / 10_000,
    recentSessionCosts,
  };
}

export function readUsageSummary({ baseDir = configDir(homedir()) } = {}) {
  const path = usageSummaryPath(baseDir);
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (
      parsed &&
      typeof parsed.totalTokens === 'number' &&
      typeof parsed.todayTokens === 'number' &&
      typeof parsed.weekTokens === 'number' &&
      typeof parsed.monthTokens === 'number' &&
      typeof parsed.todayCostUsd === 'number'
    ) {
      return parsed;
    }
  } catch {
    // Ignore corrupt or legacy summary snapshot so it refreshes cleanly.
  }
  return null;
}

export function saveUsageSummary(summary, { baseDir = configDir(homedir()) } = {}) {
  const path = usageSummaryPath(baseDir);
  try {
    writeFileAtomic(path, JSON.stringify(summary) + '\n');
  } catch {
    // Ignore write failures silently.
  }
  return summary;
}

function attachSessionCost(summary, sessionId) {
  if (!summary) return null;
  const sid = sessionId ? String(sessionId).slice(0, 16) : null;
  const sessionCostUsd =
    sid && summary.recentSessionCosts && typeof summary.recentSessionCosts[sid] === 'number'
      ? summary.recentSessionCosts[sid]
      : null;
  return sessionCostUsd !== null ? { ...summary, sessionCostUsd } : summary;
}

function snapshotWhileScanning(existing, todayKey, sessionId) {
  if (!existing || existing.partial) return { partial: true };
  if (existing.date === todayKey) return attachSessionCost(existing, sessionId);
  // Across midnight only the all-time total from the previous snapshot is still applicable.
  return { totalTokens: existing.totalTokens };
}

export async function getOrRefreshUsageSummary({
  home = homedir(),
  baseDir = configDir(home),
  now = Date.now(),
  maxAgeMs = 5 * 60 * 1000,
  sessionId = null,
  deltaTokens = 0,
  deltaCostUsd = 0,
  hasRunningSubagents = false,
  allowScan = true,
  requestRefresh = null,
  fallbackEntries = null,
  parentMap = null,
} = {}) {
  const todayKey = localDateKey(now);
  const existing = readUsageSummary({ baseDir });
  const shortSid = sessionId ? String(sessionId).slice(0, 16) : null;
  const effectiveMaxAgeMs = hasRunningSubagents ? Math.min(maxAgeMs, 20_000) : maxAgeMs;

  if (
    existing &&
    !existing.partial &&
    existing.date === todayKey &&
    typeof existing.updatedAt === 'number' &&
    now - existing.updatedAt < effectiveMaxAgeMs
  ) {
    if (deltaTokens > 0 || deltaCostUsd > 0) {
      const nextRecent = { ...(existing.recentSessionCosts || {}) };
      if (shortSid && deltaCostUsd > 0) {
        nextRecent[shortSid] = Math.round(((nextRecent[shortSid] || 0) + deltaCostUsd) * 10_000) / 10_000;
      }
      const bumped = {
        ...existing,
        todayTokens: existing.todayTokens + deltaTokens,
        weekTokens: existing.weekTokens + deltaTokens,
        monthTokens: existing.monthTokens + deltaTokens,
        totalTokens: existing.totalTokens + deltaTokens,
        todayCostUsd: Math.round((existing.todayCostUsd + deltaCostUsd) * 10_000) / 10_000,
        recentSessionCosts: nextRecent,
      };
      return attachSessionCost(saveUsageSummary(bumped, { baseDir }), sessionId);
    }
    return attachSessionCost(existing, sessionId);
  }

  if (allowScan) {
    if (requestRefresh) {
      if (await requestRefresh({ home, baseDir, now })) {
        return snapshotWhileScanning(existing, todayKey, sessionId);
      }
    } else {
      const scan = await scanConversationHistory({ home, baseDir });
      if (scan.incomplete) return snapshotWhileScanning(existing, todayKey, sessionId);
      if (scan.supported && (scan.entries.length || !fallbackEntries?.length)) {
        const resolvedParents = parentMap || (scan.entries.length ? await readConversationParentMap({ home }) : null);
        const summary = computeUsageSummary(scan.entries, { now, parentMap: resolvedParents, home, baseDir });
        return attachSessionCost(saveUsageSummary(summary, { baseDir }), sessionId);
      }
    }
  }

  if (Array.isArray(fallbackEntries) && fallbackEntries.length > 0) {
    const summary = computeUsageSummary(fallbackEntries, { now, parentMap, home, baseDir });
    return attachSessionCost(saveUsageSummary(summary, { baseDir }), sessionId);
  }

  if (existing) {
    const rolled =
      existing.date === todayKey
        ? { ...existing, recentSessionCosts: { ...(existing.recentSessionCosts || {}) } }
        : { ...existing, date: todayKey, todayTokens: 0, todayCostUsd: 0, recentSessionCosts: { ...(existing.recentSessionCosts || {}) }, updatedAt: now };
    if (deltaTokens > 0 || deltaCostUsd > 0) {
      rolled.todayTokens += deltaTokens;
      rolled.weekTokens += deltaTokens;
      rolled.monthTokens += deltaTokens;
      rolled.totalTokens += deltaTokens;
      rolled.todayCostUsd = Math.round((rolled.todayCostUsd + deltaCostUsd) * 10_000) / 10_000;
      if (shortSid && deltaCostUsd > 0) {
        rolled.recentSessionCosts[shortSid] = Math.round(((rolled.recentSessionCosts[shortSid] || 0) + deltaCostUsd) * 10_000) / 10_000;
      }
    }
    return attachSessionCost(saveUsageSummary(rolled, { baseDir }), sessionId);
  }

  return null;
}

function loadScanCache(cacheFile) {
  try {
    if (!existsSync(cacheFile)) return { version: CACHE_SCHEMA_VERSION, files: {} };
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (parsed?.version === CACHE_SCHEMA_VERSION && parsed.files && typeof parsed.files === 'object') {
      return parsed;
    }
  } catch {
    // Ignore corrupted cache and rebuild cleanly.
  }
  return { version: CACHE_SCHEMA_VERSION, files: {} };
}

function saveScanCache(cacheFile, cache) {
  try {
    writeFileAtomic(cacheFile, JSON.stringify(cache));
  } catch {
    // Ignore write failures silently.
  }
}

export function defaultConversationRoots(home = homedir()) {
  return [
    { source: 'cli', dir: join(home, '.gemini', 'antigravity-cli', 'conversations') },
    { source: 'desktop', dir: join(home, '.gemini', 'antigravity', 'conversations') },
  ];
}

// The native iterator holds a SQLite read snapshot and streams metadata without materializing a whole DB.
// The paged fallback also runs in the same read transaction on early experimental node:sqlite builds.
function* usageRows(db) {
  const sql = 'SELECT metadata FROM steps WHERE step_type = 15 AND status = 3';
  const statement = db.prepare(sql);
  if (typeof statement.iterate === 'function') {
    yield* statement.iterate();
    return;
  }
  const paged = db.prepare(`${sql} LIMIT ? OFFSET ?`);
  for (let offset = 0; ; offset += ROW_BATCH_SIZE) {
    const rows = paged.all(ROW_BATCH_SIZE, offset);
    yield* rows;
    if (rows.length < ROW_BATCH_SIZE) return;
  }
}

async function readDbUsage(DatabaseSync, path, session, source) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const entries = [];
    let rows = 0;
    for (const row of usageRows(db)) {
      const entry = parseStepUsageMetadata(row.metadata, { session, source });
      if (entry) entries.push(entry);
      if (++rows % ROW_BATCH_SIZE === 0) await yieldToEventLoop();
    }
    return entries;
  } finally {
    db.close(); // Releases the read transaction, including on parse/query failure.
  }
}

export async function scanConversationHistory({
  home = homedir(),
  baseDir = configDir(home),
  roots = null,
  sourceFilter = 'all',
  useCache = true,
} = {}) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { supported: false, entries: [], scannedDbs: 0, cachedDbs: 0, incomplete: false };
  }

  const cacheFile = scanCachePath(baseDir);
  const files = useCache ? loadScanCache(cacheFile).files : {};
  const listedDirs = new Set();
  const seen = new Set();
  const pending = [];
  const groups = [];
  let scannedDbs = 0;
  let cachedDbs = 0;
  let dirty = false;
  let incomplete = false;

  // Freeze the work list once per pass. Writes to an active conversation cannot move it ahead of older DBs.
  for (const { source, dir } of roots || defaultConversationRoots(home)) {
    if (sourceFilter !== 'all' && source !== sourceFilter) continue;
    let names;
    try {
      names = readdirSync(dir);
    } catch (err) {
      if (err.code === 'ENOENT') listedDirs.add(dir);
      else incomplete = true;
      continue;
    }
    listedDirs.add(dir);
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      const path = join(dir, name);
      seen.add(path);
      const stamp = getDbVersionStamp(path); // Includes SQLite WAL changes before checkpoint.
      const previous = files[path];
      if (stamp && previous?.stamp === stamp && Array.isArray(previous.entries)) {
        cachedDbs++;
        groups.push(previous.entries);
      } else {
        pending.push({ path, stamp, session: name.slice(0, -3), source });
      }
    }
  }

  for (const { path, stamp, session, source } of pending) {
    try {
      const entries = await readDbUsage(DatabaseSync, path, session, source);
      groups.push(entries);
      if (stamp) {
        files[path] = { stamp, entries };
        dirty = true;
      }
      scannedDbs++;
    } catch (err) {
      // A new/legacy DB may not have a usable steps table yet. Recheck it on the next pass.
      const code = err?.errcode & 0xff;
      const unknownSchema = code === 1 && /^no such (table|column):/i.test(err.message);
      if (!files[path] && (unknownSchema || code === 26 /* SQLITE_NOTADB */)) continue;
      // A transient read error must never cache an empty DB or publish an undercount.
      incomplete = true;
      if (Array.isArray(files[path]?.entries)) groups.push(files[path].entries);
    }
  }

  if (useCache) {
    for (const path of Object.keys(files)) {
      if (listedDirs.has(dirname(path)) && !seen.has(path)) {
        delete files[path];
        dirty = true;
      }
    }
    if (dirty) saveScanCache(cacheFile, { version: CACHE_SCHEMA_VERSION, files });
  }
  return { supported: true, entries: groups.flat(), scannedDbs, cachedDbs, incomplete };
}
