import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSwapHint } from './account-quota.mjs';
import { readAccountIndex, readActiveAccountState } from './account-store.mjs';
import { classifyAgentActivity, extractNativeCostUsd } from './agent-state.mjs';
import { sanitizeText } from './ansi.mjs';
import { loadConfig } from './config.mjs';
import { readGitInfo } from './git.mjs';
import { getOrRefreshUsageSummary } from './history-scan.mjs';
import { maybeTriggerBackgroundPricingSync } from './pricing-sync.mjs';
import { extractAccountKey, syncSharedQuota } from './quota-sync.mjs';
import { renderFallback, renderStatusline } from './render.mjs';
import { readConversationSummaryTitle, readLatestStepTiming } from './step-timing.mjs';
import { buildTabTitle, syncTabTitle } from './tab-title.mjs';
import { deriveSessionId, maybeCaptureRedactedPayload, peekSessionState, recordTelemetry, resolveSessionTitles } from './telemetry.mjs';
import { isNativeTitleActive, readNativeTitleMarker, shouldForceStatuslineTabSync, touchNativeTitleMarker } from './title.mjs';

const GIT_DIRTY_CACHE_MS = 3000;

export async function runStatusline({ stdin = process.stdin, stdout = process.stdout, env = process.env, argv = process.argv } = {}) {
  let raw = '';
  for await (const chunk of stdin) {
    raw += chunk;
  }

  const config = loadConfig();
  const plain = argv.includes('--plain');
  const color = !('NO_COLOR' in env) && String(env.TERM || '').toLowerCase() !== 'dumb' && !plain && config.theme !== 'mono';

  try {
    const payload = JSON.parse(raw);
    const now = Date.now();
    maybeCaptureRedactedPayload(payload);
    const activeAccountState = readActiveAccountState();
    const accountIndex = readAccountIndex();
    const prevSession = peekSessionState(payload);

    // Resolve and stick this window's owning account (ground-truth payload email match -> sticky session -> active fallback).
    let sessionAccount = null;
    const liveAccountKey = extractAccountKey(payload, { fallbackAccountKey: null });
    const hasLiveAccountIdentity = Boolean(liveAccountKey && liveAccountKey !== 'default');
    if (accountIndex.accounts.length > 0) {
      if (hasLiveAccountIdentity) {
        const byEmail = accountIndex.accounts.find(
          (a) => a.emailHash === liveAccountKey || a.quotaKey === liveAccountKey,
        );
        if (byEmail) sessionAccount = { id: byEmail.id, alias: byEmail.alias, quotaKey: byEmail.quotaKey };
      } else {
        if (prevSession?.accountId) {
          const sticky = accountIndex.accounts.find((a) => a.id === prevSession.accountId);
          if (sticky) sessionAccount = { id: sticky.id, alias: sticky.alias, quotaKey: sticky.quotaKey };
        }
        if (!sessionAccount && prevSession?.accountAlias) {
          sessionAccount = { id: prevSession.accountId || null, alias: prevSession.accountAlias, quotaKey: null };
        }
        if (!sessionAccount && activeAccountState?.activeAccountId) {
          const activeSlot = accountIndex.accounts.find((a) => a.id === activeAccountState.activeAccountId);
          if (activeSlot) sessionAccount = { id: activeSlot.id, alias: activeSlot.alias, quotaKey: activeSlot.quotaKey };
        }
      }
    }

    const syncedQuota = payload?.quota
      ? syncSharedQuota(payload.quota, {
          now,
          accountKey: extractAccountKey(payload, {
            fallbackAccountKey: sessionAccount?.quotaKey ?? activeAccountState?.activeQuotaKey ?? null,
          }),
        })
      : null;
    const effectivePayload = syncedQuota && syncedQuota !== payload.quota ? { ...payload, quota: syncedQuota } : payload;
    const cwd = effectivePayload?.workspace?.current_dir || effectivePayload?.cwd || null;
    const wantGitStatus = Boolean(config.show.gitDirty || config.show.gitDiff);
    const canReuseGitStatus = Boolean(
      wantGitStatus &&
        prevSession &&
        prevSession.cwd === cwd &&
        typeof prevSession.gitCheckedAt === 'number' &&
        now - prevSession.gitCheckedAt < GIT_DIRTY_CACHE_MS &&
        (!config.show.gitDiff || (typeof prevSession.gitAdded === 'number' && typeof prevSession.gitRemoved === 'number')),
    );
    const git =
      config.show.git && cwd
        ? readGitInfo(cwd, {
            checkDirty: config.show.gitDirty,
            checkDiff: config.show.gitDiff,
            cachedDirty: canReuseGitStatus ? Boolean(prevSession.dirty) : null,
            cachedDiff:
              canReuseGitStatus && config.show.gitDiff
                ? { added: prevSession.gitAdded, removed: prevSession.gitRemoved }
                : null,
          })
        : null;

    const hasPayloadTitle = Boolean(sanitizeText(effectivePayload?.conversation_title || ''));
    const summaryTitle =
      config.tabTitle && !hasPayloadTitle && config.tabTitleSource !== 'dir' && config.dbTiming !== false
        ? readConversationSummaryTitle(effectivePayload, {
            prevDbStamp: prevSession?.summaryDbStamp ?? null,
            prevTitle: prevSession?.conversationTitle ?? null,
            prevCheckedAt: prevSession?.summaryTitleCheckedAt ?? null,
            now,
            recheckIntervalMs: 15_000,
          })
        : null;
    const { conversationTitle, customTitle } = resolveSessionTitles(effectivePayload, prevSession, {
      dbTitle: summaryTitle?.title ?? null,
    });
    const stepTiming = config.dbTiming
      ? await readLatestStepTiming(effectivePayload, {
          prevDbStamp: prevSession?.dbStamp ?? null,
          prevWaitingForInput: Boolean(prevSession?.dbWaitingForInput),
        })
      : null;

    // During ask_question prompts, AGY keeps agent_state="working" while steps.status=9 in local DB.
    const dbWaitingNow = Boolean(stepTiming?.waitingForInput);
    const dbWaitingPrev = Boolean(prevSession?.dbWaitingForInput);
    const livePayload =
      dbWaitingNow && effectivePayload.waiting_for_input !== true
        ? { ...effectivePayload, waiting_for_input: true }
        : effectivePayload;

    const activity = classifyAgentActivity(livePayload);

    // Keep terminal tab title locked in real time with live agent state:
    // even when AGY's native `settings.json.title` hook is active, AGY can lag or skip
    // invoking `title` on fast idle <-> working / tool / waiting transitions. Push a
    // fast cached-TTY OSC update whenever live state or title drifts from the last emitted title.
    let tabSync = null;
    const sessionIdForTitle = deriveSessionId(effectivePayload);
    if (!plain && config.tabTitle) {
      const liveTitlePayload =
        conversationTitle && !hasPayloadTitle
          ? { ...livePayload, conversation_title: conversationTitle }
          : livePayload;
      const nativeMarker = readNativeTitleMarker(sessionIdForTitle);
      const nativeActive = isNativeTitleActive(sessionIdForTitle, { now, hostPid: process.ppid, marker: nativeMarker });
      const newlyDiscoveredDbTitle = Boolean(!hasPayloadTitle && !prevSession?.conversationTitle && conversationTitle && !customTitle);
      const desiredTitle = buildTabTitle(liveTitlePayload, { config, git, customTitle });
      if (
        shouldForceStatuslineTabSync({
          nativeActive,
          nativeMarker,
          prevSession,
          nextActivity: activity,
          desiredTitle,
          newlyDiscoveredDbTitle,
          dbWaitingChanged: dbWaitingNow !== dbWaitingPrev,
        })
      ) {
        tabSync = syncTabTitle(liveTitlePayload, {
          config,
          git,
          customTitle,
          prevTabTitle: prevSession?.lastTabTitle || null,
          prevTabHostPid: prevSession?.lastTabHostPid ?? null,
          prevTabTty: prevSession?.lastTabTty || null,
          hostPidHint: process.ppid,
          force: nativeActive,
          resolveOpts: { env },
        });
        if (nativeActive && tabSync?.written && tabSync.title) {
          touchNativeTitleMarker(sessionIdForTitle, { now, hostPid: process.ppid, title: tabSync.title });
        }
      }
    }

    const telemetry = recordTelemetry(livePayload, {
      now,
      git,
      stepTiming,
      summaryTitle,
      prevSession,
      tabSync,
      sessionAccount,
      cacheTtlSec: config.cacheTtlSec,
      enableLedger: config.ledger,
    });
    let usageSummary = null;
    if (
      config.show.todayTokens ||
      config.show.weekTokens ||
      config.show.monthTokens ||
      config.show.totalTokens ||
      config.show.todayCost ||
      config.show.cost
    ) {
      usageSummary = await getOrRefreshUsageSummary({
        now,
        sessionId: telemetry.sessionId,
        deltaTokens: telemetry.turnTokensDelta || 0,
        deltaCostUsd: telemetry.turnCostDeltaUsd || 0,
        hasRunningSubagents: activity.runningSubagents > 0,
        allowScan: config.dbTiming,
        // Cap synchronous cold-scan time per statusline tick so large histories never trip CLI timeouts.
        scanBudgetMs: 800,
      });
    }

    const nativeCostUsd = extractNativeCostUsd(livePayload);
    const effectiveSessionCostUsd = Math.max(telemetry.sessionCostUsd || 0, usageSummary?.sessionCostUsd || 0, nativeCostUsd || 0);
    const effectiveTelemetry =
      effectiveSessionCostUsd !== telemetry.sessionCostUsd
        ? { ...telemetry, sessionCostUsd: effectiveSessionCostUsd }
        : telemetry;

    if (config.pricingAutoSync) {
      maybeTriggerBackgroundPricingSync({ enabled: true, now, env });
    }

    const effectiveAccountId = hasLiveAccountIdentity
      ? sessionAccount?.id || null
      : sessionAccount?.id || activeAccountState?.activeAccountId || null;
    const swapHint =
      config.swapHint !== false && effectiveAccountId
        ? computeSwapHint({
            payload: livePayload,
            activeAccountId: effectiveAccountId,
            now,
          })
        : null;

    const visibleSessionAccount = accountIndex.accounts.length >= 2 ? sessionAccount : null;

    const rendered = renderStatusline(livePayload, {
      config,
      now,
      color,
      git,
      telemetry: effectiveTelemetry,
      usageSummary,
      swapHint,
      sessionAccount: visibleSessionAccount,
      env,
      themeOptions: { env },
    });
    stdout.write(`${rendered}\n`);
  } catch {
    const fallback = renderFallback(config, { color });
    stdout.write(`${fallback}\n`);
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectInvocation()) {
  await runStatusline();
}
