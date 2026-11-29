import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIN_BUSY_STATES } from './agent-state.mjs';
import { sanitizeText } from './ansi.mjs';
import { configDir, loadConfig } from './config.mjs';
import { readGitInfo } from './git.mjs';
import { readConversationSummaryTitle, readConversationWaitingForInput } from './step-timing.mjs';
import { buildTabTitle } from './tab-title.mjs';
import { deriveSessionId, peekSessionState, resolveSessionTitles, sessionsDir } from './telemetry.mjs';

const NATIVE_TITLE_FRESH_MS = 60_000;
const NATIVE_TITLE_TOUCH_INTERVAL_MS = 120_000;

export function nativeTitleMarkerPath(sessionId, baseDir = configDir(homedir())) {
  return join(sessionsDir(baseDir), `${sessionId}.title`);
}

export function readNativeTitleMarker(sessionId, baseDir = configDir(homedir())) {
  if (!sessionId) return null;
  const markerPath = nativeTitleMarkerPath(sessionId, baseDir);
  if (!existsSync(markerPath)) return null;
  try {
    const raw = readFileSync(markerPath, 'utf8').trim();
    const firstColon = raw.indexOf(':');
    if (firstColon < 0) return null;
    const ts = Number(raw.slice(0, firstColon));
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const rest = raw.slice(firstColon + 1);
    const secondColon = rest.indexOf(':');
    const rawPid = secondColon >= 0 ? rest.slice(0, secondColon) : rest;
    const pid = Number(rawPid);
    const title = secondColon >= 0 ? rest.slice(secondColon + 1).trim() || null : null;
    return { ts, pid: Number.isFinite(pid) && pid > 1 ? pid : null, title };
  } catch {
    return null;
  }
}

export function touchNativeTitleMarker(
  sessionId,
  { now = Date.now(), hostPid = process.ppid, baseDir = configDir(homedir()), title = null } = {},
) {
  if (!sessionId) return false;
  const markerPath = nativeTitleMarkerPath(sessionId, baseDir);
  const cleanTitle = title ? sanitizeText(title).replace(/[\r\n\t]+/g, ' ').trim() : null;
  try {
    const prev = readNativeTitleMarker(sessionId, baseDir);
    const nextTitle = cleanTitle ?? prev?.title ?? null;
    if (prev && now - prev.ts < NATIVE_TITLE_TOUCH_INTERVAL_MS && prev.pid === hostPid && prev.title === nextTitle) {
      return true;
    }
    mkdirSync(dirname(markerPath), { recursive: true });
    const pidVal = Number.isFinite(hostPid) ? hostPid : 0;
    const line = nextTitle ? `${now}:${pidVal}:${nextTitle}\n` : `${now}:${pidVal}\n`;
    writeFileSync(markerPath, line, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function isNativeTitleActive(
  sessionId,
  { now = Date.now(), hostPid = process.ppid, baseDir = configDir(homedir()), marker = undefined } = {},
) {
  const m = marker !== undefined ? marker : readNativeTitleMarker(sessionId, baseDir);
  if (!m) return false;
  const ageMs = now - m.ts;
  if (ageMs < 0 || ageMs < NATIVE_TITLE_FRESH_MS) return true;
  if (ageMs < 24 * 60 * 60 * 1000 && m.pid !== null && typeof hostPid === 'number' && m.pid === hostPid) {
    return true;
  }
  return false;
}

/**
 * Decide whether statusline.mjs should push an immediate OSC tab title update.
 * Even when AGY's native `settings.json.title` hook is active, AGY may lag or skip
 * invoking `title` on fast idle <-> working / tool / waiting state transitions.
 * Pushing a single cached-TTY OSC update on transitions or title drift keeps tabs instant
 * while remaining a zero-write no-op once the emitted title matches live state.
 */
export function shouldForceStatuslineTabSync({
  nativeActive = false,
  nativeMarker = null,
  prevSession = null,
  nextActivity = null,
  desiredTitle = null,
  newlyDiscoveredDbTitle = false,
  dbWaitingChanged = false,
} = {}) {
  if (!nativeActive) return true;
  if (newlyDiscoveredDbTitle || dbWaitingChanged) return true;
  if (prevSession && nextActivity) {
    if (prevSession.activityKind && prevSession.activityKind !== nextActivity.kind) return true;
    if ((prevSession.runningSubagents || 0) !== (nextActivity.runningSubagents || 0)) return true;
  }
  if (desiredTitle) {
    if (nativeMarker?.title && nativeMarker.title !== desiredTitle) return true;
    if (!nativeMarker?.title && prevSession?.lastTabTitle && prevSession.lastTabTitle !== desiredTitle) return true;
  }
  return false;
}

export function renderNativeTitle(
  payload = {},
  {
    config = loadConfig(),
    prevSession = undefined,
    home = homedir(),
    baseDir = configDir(home),
    summaryDbPath = null,
    now = Date.now(),
    hostPid = process.ppid,
    touchMarker = true,
  } = {},
) {
  if (config.tabTitle === false) return '';

  const p = payload && typeof payload === 'object' ? payload : {};
  const sessionId = deriveSessionId(p);
  const prev = prevSession !== undefined ? prevSession : peekSessionState(p, { baseDir });
  const hasPayloadTitle = Boolean(sanitizeText(p?.conversation_title || ''));
  const summaryLookup =
    !hasPayloadTitle && config.tabTitleSource !== 'dir' && config.dbTiming !== false
      ? readConversationSummaryTitle(p, {
          home,
          dbPath: summaryDbPath,
          prevDbStamp: prev?.summaryDbStamp ?? null,
          prevTitle: prev?.conversationTitle ?? null,
          prevCheckedAt: prev?.summaryTitleCheckedAt ?? null,
          now,
          recheckIntervalMs: 5_000,
        })
      : null;
  const { conversationTitle, customTitle } = resolveSessionTitles(p, prev, {
    dbTitle: summaryLookup?.title ?? null,
  });

  const cwd = p?.workspace?.current_dir || p?.cwd || prev?.cwd || null;
  const needsGit = config.tabTitleSource === 'dir' || (!customTitle && !conversationTitle);
  let git = null;
  if (needsGit && cwd) {
    if (prev && prev.cwd === cwd && prev.branch) {
      git = { branch: prev.branch, dirty: Boolean(prev.dirty) };
    } else {
      // Zero-subprocess .git/HEAD lookup only.
      git = readGitInfo(cwd, { checkDirty: false, checkDiff: false });
    }
  }

  const rawState = String(p?.agent_state || '').trim().toLowerCase();
  const isBusyState = MAIN_BUSY_STATES.has(rawState);
  const waitingForInput =
    p?.waiting_for_input === true ||
    (isBusyState &&
      p?.tool_confirmation_pending !== true &&
      config.dbTiming !== false &&
      readConversationWaitingForInput(p, {
        home,
        prevDbStamp: prev?.dbStamp ?? null,
        prevWaitingForInput: Boolean(prev?.dbWaitingForInput),
      }));

  let effectivePayload = conversationTitle && !hasPayloadTitle ? { ...p, conversation_title: conversationTitle } : p;
  if (waitingForInput && effectivePayload.waiting_for_input !== true) {
    effectivePayload = { ...effectivePayload, waiting_for_input: true };
  }
  const rawTitle = buildTabTitle(effectivePayload, { config, git, customTitle });
  const title = rawTitle ? sanitizeText(rawTitle).replace(/[\r\n\t]+/g, ' ') : '';
  if (touchMarker) {
    touchNativeTitleMarker(sessionId, { now, hostPid, baseDir, title });
  }
  return title;
}

export async function runTitleCommand({
  stdin = process.stdin,
  stdout = process.stdout,
  home = homedir(),
  baseDir = configDir(home),
  summaryDbPath = null,
  config = undefined,
  now = Date.now(),
  hostPid = process.ppid,
} = {}) {
  let raw = '';
  for await (const chunk of stdin) {
    raw += chunk;
  }

  try {
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const cfg = config ?? loadConfig();
    const title = renderNativeTitle(payload, { config: cfg, home, baseDir, summaryDbPath, now, hostPid });
    if (title) {
      stdout.write(`${title}\n`);
    }
  } catch {
    // Never emit error noise into the terminal window title.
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
  await runTitleCommand();
}
