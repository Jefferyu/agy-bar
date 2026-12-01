import { readActiveAccountState } from './account-store.mjs';
import { bold, clipPlain, detectColorDepth, fg, visibleWidth } from './ansi.mjs';
import { loadConfig } from './config.mjs';
import { formatUsd } from './pricing.mjs';
import { isBucketResetDue, isWeeklyBucketBlocking, mergeQuotaSnapshots, readSharedQuota } from './quota-sync.mjs';
import { formatReset, formatTtft, renderBar } from './render.mjs';
import { listSessions } from './telemetry.mjs';
import { resolvePalette } from './themes.mjs';

const QUOTA_LABELS = Object.freeze({
  'gemini-5h': '5h',
  'gemini-weekly': '7d',
  '3p-5h': 'Claude 5h',
  '3p-weekly': 'Claude 7d',
  'gemini-argon-wtu-weekly': 'Argon 7d',
});

function formatAge(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m ago`;
}

function formatTtl(lastActivityAt, ttlSec, now) {
  if (typeof lastActivityAt !== 'number') return '--';
  const rem = Math.max(0, Math.round((ttlSec * 1000 - (now - lastActivityAt)) / 1000));
  if (rem === 0) return 'exp';
  if (rem < 60) return `${rem}s`;
  return `${Math.floor(rem / 60)}m${String(rem % 60).padStart(2, '0')}s`;
}

function padRight(text, len) {
  const s = String(text || '');
  const w = visibleWidth(s);
  if (w > len) {
    const clipped = clipPlain(s, Math.max(1, len - 1));
    const rem = Math.max(0, len - visibleWidth(clipped) - 1);
    return `${clipped}…${' '.repeat(rem)}`;
  }
  return s + ' '.repeat(Math.max(0, len - w));
}

function padLeft(text, len) {
  const s = String(text || '');
  const w = visibleWidth(s);
  return w >= len ? s : ' '.repeat(len - w) + s;
}

function describeMonitorState(session, p, useColor) {
  const kind = session.activityKind || (session.isBusy ? 'working' : 'idle');
  if (kind === 'confirm' || kind === 'input') {
    return {
      dot: bold(fg('?', p.warn, useColor), useColor),
      label: kind,
      tone: p.warn,
      strong: true,
    };
  }
  if (kind === 'error') {
    return {
      dot: bold(fg('✗', p.danger, useColor), useColor),
      label: 'error',
      tone: p.danger,
      strong: true,
    };
  }
  if (kind === 'subagents') {
    return {
      dot: fg('●', p.accent, useColor),
      label: `sub:${session.runningSubagents || 1}`,
      tone: p.accent,
      strong: false,
    };
  }
  if (kind === 'tasks') {
    return {
      dot: fg('●', p.accent, useColor),
      label: `task:${session.runningTasks || 1}`,
      tone: p.accent,
      strong: false,
    };
  }
  if (kind === 'startup') {
    return {
      dot: fg('…', p.muted, useColor),
      label: session.agentState === 'authenticating' ? 'auth' : 'init',
      tone: p.muted,
      strong: false,
    };
  }
  if (kind === 'working') {
    return {
      dot: fg('●', p.warn, useColor),
      label: session.agentState || 'working',
      tone: p.warn,
      strong: false,
    };
  }
  return {
    dot: session.ageMs <= 5 * 60 * 1000 ? fg('●', p.good, useColor) : fg('○', p.muted, useColor),
    label: session.agentState || 'idle',
    tone: p.text,
    strong: false,
  };
}

export function renderMonitorFrame(
  sessions,
  { now = Date.now(), config = loadConfig(), color = true, env = process.env, columns = process.stdout.columns || 98, sharedQuota = null } = {},
) {
  const resolved = resolvePalette(config.theme, { env });
  const colorDepth = detectColorDepth(env);
  const useColor = Boolean(color) && resolved.color && colorDepth !== 'none' ? colorDepth : false;
  const p = resolved.palette;
  const lines = [];
  const ruleWidth = Math.min(104, Math.max(76, columns || 98));

  const activeCount = sessions.filter((s) => s.ageMs <= 5 * 60 * 1000).length;
  const waitingCount = sessions.filter((s) => s.activityKind === 'confirm' || s.activityKind === 'input').length;
  const waitSuffix = waitingCount > 0 ? ` · ${waitingCount} waiting` : '';
  lines.push(
    bold(fg('agy-bar monitor', p.accent, useColor), useColor) +
      fg(` · ${sessions.length} recent CLI session${sessions.length === 1 ? '' : 's'} (${activeCount} active${waitSuffix}) · Ctrl+C to quit`, p.muted, useColor),
  );
  lines.push(fg('─'.repeat(ruleWidth), p.sep, useColor));

  // Merge quota across shared cache + all sessions so the freshest reset window and usage always win.
  const latestQuota = mergeQuotaSnapshots(
    [sharedQuota, ...sessions.map((s) => ({ quota: s.quota, observedAt: s.updatedAt }))],
    now,
  );
  if (latestQuota) {
    const labelOrder = Object.keys(QUOTA_LABELS);
    const sortedEntries = Object.entries(latestQuota).sort(([a], [b]) => {
      const ia = labelOrder.indexOf(a);
      const ib = labelOrder.indexOf(b);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
    });
    const qItems = [];
    for (const [id, q] of sortedEntries) {
      const frac = typeof q.remaining_fraction === 'number' ? q.remaining_fraction : q.remaining;
      if (typeof frac !== 'number') continue;
      const pct = Math.round(frac * 100);
      const due = isBucketResetDue(q, now);
      const blockedByWeekly = due && isWeeklyBucketBlocking(id, latestQuota, now);
      const resetReady = due && !blockedByWeekly;
      const rawTone = pct <= config.quotaDanger ? p.danger : pct <= config.quotaWarn ? p.warn : p.good;
      const tone = resetReady && pct <= config.quotaDanger ? p.warn : rawTone;
      const bar = renderBar(frac, { width: 6, style: config.barStyle, fillColor: tone, trackColor: p.track, color: useColor });
      const resetText = resetReady ? 'ready' : formatReset(q, now);
      const resetPart = resetText ? fg(` (${resetText})`, resetReady ? p.good : p.muted, useColor) : '';
      const label = QUOTA_LABELS[id] || id;
      qItems.push(`${fg(label, p.muted, useColor)} ${bar} ${fg(`${pct}%`, tone, useColor)}${resetPart}`);
    }
    if (qItems.length > 0) {
      lines.push(`${fg('Quota: ', p.muted, useColor)}${qItems.join(fg(' │ ', p.sep, useColor))}`);
      lines.push(fg('─'.repeat(ruleWidth), p.sep, useColor));
    }
  }

  if (sessions.length === 0) {
    lines.push(fg('No active agy CLI sessions detected yet.', p.muted, useColor));
    lines.push(fg('Start one or more `agy` terminals with agy-bar installed to monitor them live here.', p.muted, useColor));
    return lines.join('\n');
  }

  const showAccountCol = sessions.some((s) => Boolean(s.accountAlias));
  const wsWidth = showAccountCol ? 19 : 22;
  const acctHeader = showAccountCol ? `${padRight('Acct', 11)} ` : '';
  lines.push(
    fg(
      `${padRight('State', 10)} ${acctHeader}${padRight('Workspace / Branch', wsWidth)} ${padRight('Model', 17)} ${padRight('Context', 14)} ${padRight('Cache / TTL', 12)} ${padLeft('TTFT', 6)} ${padLeft('Speed', 7)} ${padLeft('Cost', 7)}`,
      p.muted,
      useColor,
    ),
  );

  const healthyCtxColor = config.colorMode === 'distinct' ? p.accent : p.good;

  for (const s of sessions) {
    const state = describeMonitorState(s, p, useColor);
    const stateLabel = padRight(state.label, 8);
    const styledState = state.strong ? bold(fg(stateLabel, state.tone, useColor), useColor) : fg(stateLabel, state.tone, useColor);
    const acctCell = showAccountCol
      ? `${fg(padRight(s.accountAlias ? `@${s.accountAlias}` : '--', 11), s.accountAlias ? p.accent : p.muted, useColor)} `
      : '';
    const ws = s.workspaceName || s.sessionId.slice(0, 10);
    const branchPart = s.branch ? `:${s.branch}${s.dirty ? '*' : ''}` : '';
    const wsCell = padRight(`${ws}${branchPart}`, wsWidth);
    const modelCell = padRight(s.model || '--', 17);

    const pct = typeof s.usedPct === 'number' ? s.usedPct : null;
    const ctxTone =
      pct === null ? p.muted : pct >= config.contextDanger ? p.danger : pct >= config.contextWarn ? p.warn : healthyCtxColor;
    const ctxBar = renderBar(pct === null ? 0 : pct / 100, {
      width: 6,
      style: config.barStyle,
      fillColor: ctxTone,
      trackColor: p.track,
      color: useColor,
    });
    const ctxText = padLeft(pct !== null ? `${pct.toFixed(0)}%` : '--', 4);

    const cachePct = typeof s.cacheHitPct === 'number' ? `${Math.round(s.cacheHitPct)}%` : '--';
    const ttl = formatTtl(s.lastActivityAt, config.cacheTtlSec, now);
    const cacheCell = padRight(`${cachePct}·${ttl}`, 12);
    const ttftCell = padLeft(typeof s.lastTtftMs === 'number' && s.lastTtftMs > 0 ? formatTtft(s.lastTtftMs) : '--', 6);
    const speedCell = padLeft(typeof s.lastSpeedTokPerSec === 'number' ? `${Math.round(s.lastSpeedTokPerSec)}t/s` : '--', 7);
    const costCell = padLeft(typeof s.sessionCostUsd === 'number' && s.sessionCostUsd > 0 ? formatUsd(s.sessionCostUsd) : '--', 7);

    lines.push(
      `${state.dot} ${styledState} ` +
        acctCell +
        `${fg(wsCell, p.branch, useColor)} ` +
        `${fg(modelCell, p.text, useColor)} ` +
        `${ctxBar} ${fg(ctxText, ctxTone, useColor)}   ` +
        `${fg(cacheCell, ttl === 'exp' ? p.danger : p.muted, useColor)} ` +
        `${fg(ttftCell, p.text, useColor)} ` +
        `${fg(speedCell, p.accent, useColor)} ` +
        `${fg(costCell, p.good, useColor)} ${fg(formatAge(s.ageMs), p.muted, useColor)}`,
    );
  }

  return lines.join('\n');
}

export async function startMonitor({ intervalMs = 1000, once = false, color = true, baseDir } = {}) {
  const renderOnce = () => {
    const now = Date.now();
    const config = loadConfig();
    const sessions = listSessions({ baseDir, now, prune: true });
    const activeQuotaKey = readActiveAccountState({ baseDir })?.activeQuotaKey || null;
    const sharedQuota =
      readSharedQuota({
        baseDir,
        now,
        accountKey: activeQuotaKey || 'default',
        allowTopLevelFallback: !activeQuotaKey,
      })?.buckets || null;
    return renderMonitorFrame(sessions, { now, config, color, sharedQuota });
  };

  if (once || !process.stdout.isTTY) {
    process.stdout.write(`${renderOnce()}\n`);
    return;
  }

  const draw = () => {
    process.stdout.write('\x1b[2J\x1b[H' + renderOnce() + '\n');
  };

  draw();
  await new Promise((resolve) => {
    const timer = setInterval(draw, Math.max(250, intervalMs));
    const cleanup = () => {
      clearInterval(timer);
      process.off('SIGINT', cleanup);
      process.off('SIGTERM', cleanup);
      resolve();
    };
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
  });
}
